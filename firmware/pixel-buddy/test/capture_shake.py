"""Records one raw IMU trace from a Buddy flashed with quest-shake-diagnostics.

Usage (PowerShell, from firmware/pixel-buddy):
  & "$env:USERPROFILE\\.platformio\\penv\\Scripts\\python.exe" test\\capture_shake.py COM5 shake
Labels: tap, handling, shake, prolonged, double. The trace is written to
test\\shake_traces\\<label>-<buddy>-<timestamp>.csv and can be replayed with Run-ShakeReplay.ps1.
"""
import argparse
import pathlib
import sys
import time

import serial

COMMANDS = {"tap": b"1", "handling": b"2", "shake": b"3", "prolonged": b"4", "double": b"5"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("port")
    parser.add_argument("label", choices=sorted(COMMANDS))
    parser.add_argument("--buddy", default="b1", help="short Buddy name used in the file name")
    parser.add_argument("--out", default=str(pathlib.Path(__file__).parent / "shake_traces"))
    args = parser.parse_args()

    out_dir = pathlib.Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    path = out_dir / f"{args.label}-{args.buddy}-{time.strftime('%Y%m%d-%H%M%S')}.csv"

    with serial.Serial(args.port, 115200, timeout=0.5) as port:
        time.sleep(0.3)
        port.reset_input_buffer()
        port.write(COMMANDS[args.label])
        print(f"Recording '{args.label}' for 6 s: keep the Buddy still ~1 s, do the gesture, then keep still.")
        header, rows, deadline = [], [], time.time() + 20
        while time.time() < deadline:
            line = port.readline().decode("ascii", errors="replace").strip()
            if not line:
                continue
            if line.startswith("SC,"):
                rows.append(line[3:])
            elif line.startswith("SC-"):
                print(line)
                header.append(line)
                if line.startswith("SC-BUSY"):
                    return 1
                if line.startswith("SC-END"):
                    break
            elif line.startswith("SHAKE "):
                print(line)
        else:
            print("Timeout: no SC-END received (is quest-shake-diagnostics flashed?)", file=sys.stderr)
            return 1

    with path.open("w", newline="\n") as output:
        for line in header:
            output.write(f"# {line}\n")
        output.write("t_ms,ax_g,ay_g,az_g,flags\n")
        output.write("\n".join(rows) + "\n")
    print(f"Saved {len(rows)} samples to {path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
