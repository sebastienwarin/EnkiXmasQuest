"""Flash pre-authorised Pixel Buddies with the existing production procedure."""

import argparse
import csv
import datetime
import hashlib
import os
from pathlib import Path
import re
import subprocess
import sys
import time


ROOT = Path(__file__).resolve().parent.parent
BUILD_SCRIPT = ROOT / "tools" / "Build-Device.ps1"
FIRMWARE = ROOT / "firmware" / "pixel-buddy" / ".pio" / "build" / "quest-production" / "firmware.bin"
IMAGES = ("firmware.bin", "bootloader.bin", "partitions.bin")
FIELDS = ("datetime", "port", "vid", "pid", "serial", "efuse_mac",
          "firmware_sha256", "flash", "boot_verification", "duration_s", "error")


def describe(port):
    vid = f"{port.vid:04X}" if port.vid is not None else "unknown"
    pid = f"{port.pid:04X}" if port.pid is not None else "unknown"
    return (f"{port.device} VID={vid} PID={pid} "
            f"serial={port.serial_number!r} location={port.location!r} "
            f"description={port.description!r} manufacturer={port.manufacturer!r}")


def identity(port):
    if port.vid is None or port.pid is None or not port.serial_number:
        return None
    serial = port.serial_number.strip()
    return (port.vid, port.pid, serial) if serial else None


def parse_usb_id(value):
    if not re.fullmatch(r"[0-9a-fA-F]{4}:[0-9a-fA-F]{4}", value):
        raise argparse.ArgumentTypeError("Use VID:PID with four hexadecimal digits each, e.g. 303A:1001")
    return tuple(int(part, 16) for part in value.split(":"))


def unique_serial(key, ports):
    return sum(1 for port in ports.values()
               if port.serial_number and port.serial_number.strip() == key[2]) == 1


def read_allowlist(path):
    allowed = set()
    serials = set()
    with path.open(newline="", encoding="utf-8-sig") as source:
        reader = csv.DictReader(source)
        if reader.fieldnames != ["vid", "pid", "serial"]:
            raise ValueError("Allowlist CSV must have exactly the header: vid,pid,serial")
        for row in reader:
            if None in row or not all(row.values()):
                raise ValueError("Incomplete allowlist row")
            vid, pid = row["vid"].strip(), row["pid"].strip()
            serial = row["serial"].strip()
            if not re.fullmatch(r"[0-9a-fA-F]{4}", vid) or not re.fullmatch(r"[0-9a-fA-F]{4}", pid) or not serial:
                raise ValueError("Use four hexadecimal digits for VID/PID and a non-empty serial")
            if serial in serials:
                raise ValueError("Each USB serial must occur only once in the allowlist")
            serials.add(serial)
            allowed.add((int(vid, 16), int(pid, 16), serial))
    if not allowed:
        raise ValueError("Allowlist is empty")
    return allowed


def image_hashes():
    return {name: hashlib.sha256((FIRMWARE.parent / name).read_bytes()).hexdigest()
            for name in IMAGES}


def run_script(upload_port=None):
    args = ["powershell.exe", "-NoProfile", "-File", str(BUILD_SCRIPT)]
    if upload_port:
        args += ["-SkipBuild", "-Upload", "-Port", upload_port]
    return run_in_job(args)


def upload_unchanged(port, hashes):
    if image_hashes() != hashes:
        raise OSError("Build images changed; restart the station before flashing")
    return run_script(port)


def run_in_job(args):
    # Start a gated Python launcher, then assign it to a kill-on-close Windows
    # job before it is allowed to create PowerShell and PlatformIO children.
    import ctypes
    from ctypes import wintypes

    class BasicLimits(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_longlong),
                    ("PerJobUserTimeLimit", ctypes.c_longlong),
                    ("LimitFlags", wintypes.DWORD),
                    ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t),
                    ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t),
                    ("PriorityClass", wintypes.DWORD),
                    ("SchedulingClass", wintypes.DWORD)]

    class IoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_ulonglong) for name in
                    ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                     "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class ExtendedLimits(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", BasicLimits), ("IoInfo", IoCounters),
                    ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                    ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.SetInformationJobObject.restype = wintypes.BOOL
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.AssignProcessToJobObject.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    job = kernel.CreateJobObjectW(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    process = None
    try:
        limits = ExtendedLimits()
        limits.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        gate = ("import subprocess,sys; "
                "sys.exit(subprocess.call(sys.argv[1:]) if sys.stdin.buffer.read(1) == b'1' else 1)")
        process = subprocess.Popen([sys.executable, "-c", gate] + args,
                                   cwd=str(ROOT), stdin=subprocess.PIPE)
        if not kernel.AssignProcessToJobObject(job, wintypes.HANDLE(process._handle)):
            error = ctypes.get_last_error()
            process.stdin.close()
            process.wait()
            raise ctypes.WinError(error)
        process.stdin.write(b"1")
        process.stdin.close()
        return process.wait()
    except KeyboardInterrupt:
        print("\nInterrupted; stopping the PlatformIO process tree.", flush=True)
        raise
    finally:
        kernel.CloseHandle(job)
        if process is not None:
            if not process.stdin.closed:
                try:
                    process.stdin.close()
                except BrokenPipeError:
                    pass
            process.wait()


def append_log(path, record):
    new_file = not path.exists() or path.stat().st_size == 0
    with path.open("a", newline="", encoding="utf-8") as output:
        writer = csv.DictWriter(output, fieldnames=FIELDS)
        if new_file:
            writer.writeheader()
        writer.writerow(record)
        output.flush()
        os.fsync(output.fileno())


def prepare_log(path):
    with path.open("a+", newline="", encoding="utf-8") as output:
        output.seek(0)
        first = next(csv.reader(output), None)
        if first is not None and first != list(FIELDS):
            raise ValueError(f"Incompatible CSV log header: {path}")
        if first is None:
            csv.writer(output).writerow(FIELDS)
        output.flush()
        os.fsync(output.fileno())


def stamp(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


class Station:
    def __init__(self, allowed, ports, flash, log, firmware_hash, sleep=time.sleep,
                 confirm=input, clock=time.monotonic, allowed_usb=None):
        self.allowed = allowed
        self.allowed_usb = allowed_usb
        self.candidate_usb_ids = {key[:2] for key in allowed}
        if allowed_usb is not None:
            self.candidate_usb_ids.add(allowed_usb)
        self.ports = ports
        self.flash = flash
        self.log = log
        self.firmware_hash = firmware_hash
        self.sleep = sleep
        self.confirm = confirm
        self.clock = clock
        self.previous = {}
        self.quarantined = set()
        self.initial_serials = set()
        self.succeeded = set()
        self.failed = set()
        self.success_count = 0
        self.failed_count = 0

    def snapshot(self):
        ports = [port for port in self.ports()
                 if (port.vid, port.pid) in self.candidate_usb_ids]
        devices = [p.device.upper() for p in ports]
        if len(set(devices)) != len(devices):
            raise RuntimeError("Duplicate port names returned by serial enumeration")
        self.initial_serials.intersection_update(
            port.serial_number.strip() for port in ports if port.serial_number)
        return {p.device.upper(): p for p in ports}

    def start(self):
        self.previous = self.snapshot()
        self.initial_serials = {p.serial_number.strip() for p in self.previous.values()
                                if p.serial_number and p.serial_number.strip()}
        print("Initial candidate ports ignored until unplugged (other serial ports excluded):")
        for port in self.previous.values():
            print("  " + describe(port))
        print("Status: WAITING FOR DEVICE. Press Ctrl+C to stop.")

    def step(self):
        current = self.snapshot()
        self.quarantined.intersection_update(current)
        new = set(current) - set(self.previous)
        self.previous = current
        if not new:
            return
        if self.quarantined:
            self.quarantined.update(new)
            print("AMBIGUOUS: disconnect all previously rejected and newly connected devices.")
            return
        if len(new) != 1:
            for name in sorted(new):
                stamp("AMBIGUOUS: " + describe(current[name]))
            self.quarantined.update(new)
            print("Disconnect all new devices, then connect exactly one authorised Buddy.")
            return
        name = next(iter(new))
        port = current[name]
        key = identity(port)
        stamp("New device: " + describe(port))
        if key and key[2] in self.initial_serials:
            print("Device was present at startup; unplug it before flashing.")
            return
        if (not re.fullmatch(r"COM[1-9][0-9]*", name) or key is None
                or not (key in self.allowed or key[:2] == self.allowed_usb)):
            self.quarantined.add(name)
            print("REJECTED: USB identity is not explicitly authorised; disconnect it.")
            return
        if not unique_serial(key, current):
            self.quarantined.add(name)
            print("AMBIGUOUS: USB serial is shared by multiple ports; disconnect them.")
            return
        if key in self.succeeded:
            self.quarantined.add(name)
            print("Already flashed this session; disconnect it.")
            return
        self.sleep(1.5)
        stable = self.snapshot()
        # No other candidate port may have appeared during stabilisation.
        if (name not in stable or identity(stable[name]) != key
                or set(stable) - set(current) or not unique_serial(key, stable)):
            self.quarantined.update(set(stable) - set(current))
            if name in stable:
                self.quarantined.add(name)
            self.previous = stable
            print("AMBIGUOUS or disconnected during stabilisation; disconnect new devices and retry.")
            return
        if key in self.failed:
            answer = self.confirm(f"Confirm {name} ({key[2]}) was physically unplugged and reconnected. Type RETRY: ")
            stable = self.snapshot()
            if (answer != "RETRY" or name not in stable or identity(stable[name]) != key
                    or set(stable) - set(current) or not unique_serial(key, stable)):
                self.quarantined.update(set(stable) - set(current))
                if name in stable:
                    self.quarantined.add(name)
                self.previous = stable
                print("Retry cancelled or connection changed; disconnect the device.")
                return
        self.attempt(port, key)
        self.wait_for_removal(key)

    def attempt(self, port, key):
        started = self.clock()
        error = ""
        result = "FAILED"
        interrupted = False
        stamp(f"Flashing {port.device}...")
        try:
            code = self.flash(port.device)
            if code == 0:
                result = "SUCCESS"
                self.succeeded.add(key)
                self.failed.discard(key)
                self.success_count += 1
            else:
                error = f"PlatformIO exit code {code}"
        except KeyboardInterrupt:
            interrupted = True
            error = "Interrupted by operator; flash outcome unknown"
        except OSError as exc:
            error = str(exc)
        if result == "FAILED":
            self.failed.add(key)
            self.failed_count += 1
        self.log({
            "datetime": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
            "port": port.device, "vid": f"{key[0]:04X}", "pid": f"{key[1]:04X}",
            "serial": key[2], "efuse_mac": "", "firmware_sha256": self.firmware_hash,
            "flash": result, "boot_verification": "NOT_VERIFIED",
            "duration_s": f"{self.clock() - started:.2f}", "error": error,
        })
        stamp(f"{result} - {port.device}" + (f": {error}" if error else " (boot NOT VERIFIED)"))
        if interrupted:
            raise KeyboardInterrupt

    def wait_for_removal(self, key):
        print("Disconnect this Buddy before continuing.")
        while True:
            self.sleep(0.5)
            current = self.snapshot()
            new = set(current) - set(self.previous)
            for name in new:
                if identity(current[name]) != key:
                    self.quarantined.add(name)
                    stamp("Device appeared during flash/removal; disconnect it: " + describe(current[name]))
            self.quarantined.intersection_update(current)
            self.previous = current
            if not any(identity(port) == key for port in current.values()):
                # Debounce disconnect and catch a reset-induced COM renumbering.
                self.sleep(2)
                current = self.snapshot()
                for name in set(current) - set(self.previous):
                    if identity(current[name]) != key:
                        self.quarantined.add(name)
                        stamp("Device appeared during flash/removal; disconnect it: " + describe(current[name]))
                self.quarantined.intersection_update(current)
                self.previous = current
                if not any(identity(port) == key for port in current.values()):
                    stamp("Device disconnected. Waiting for next Buddy.")
                    return

    def summary(self):
        print(f"\nFlashed successfully: {self.success_count}\n"
              f"Failed: {self.failed_count}\n"
              f"Total attempts: {self.success_count + self.failed_count}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--inspect", action="store_true", help="list USB serial metadata without flashing")
    mode.add_argument("--auto", action="store_true", help="build once and run the flash station")
    authorisation = parser.add_mutually_exclusive_group()
    authorisation.add_argument("--allowlist", type=Path, help="strict CSV of verified vid,pid,serial identities")
    authorisation.add_argument("--allow-usb", type=parse_usb_id, metavar="VID:PID",
                               help="authorise a USB family; a unique stable serial is still required")
    parser.add_argument("--log", type=Path, default=ROOT / "artifacts" / "flash-station.csv")
    args = parser.parse_args()
    try:
        from serial.tools import list_ports
    except ImportError:
        print("pyserial is missing; use the PlatformIO Python environment.", file=sys.stderr)
        return 1
    if args.inspect:
        for port in list_ports.comports():
            print(describe(port))
        return 0
    if not args.allowlist and args.allow_usb is None:
        parser.error("--auto requires --allowlist or --allow-usb")
    if os.name != "nt":
        print("Flash Station requires Windows.", file=sys.stderr)
        return 1
    try:
        allowed = read_allowlist(args.allowlist) if args.allowlist else set()
        args.log.parent.mkdir(parents=True, exist_ok=True)
        prepare_log(args.log)
        print("========================================\n ENKI CHRISTMAS QUEST - FLASH STATION\n"
              "========================================\nEnvironment: quest-production\nMode: AUTO USB")
        if args.allow_usb is not None:
            print(f"USB family authorised: {args.allow_usb[0]:04X}:{args.allow_usb[1]:04X}\n"
                  "WARNING: VID/PID does not prove this is a Pixel Buddy. Isolate the station "
                  "from the Gateway and other serial devices; USB serials must be unique and stable.")
        else:
            print("Authorisation: STRICT SERIAL ALLOWLIST")
        if run_script() != 0:
            print("Build FAILED; station not started.", file=sys.stderr)
            return 1
        hashes = image_hashes()
        firmware_hash = hashes["firmware.bin"]
        print(f"Build: SUCCESS\nFirmware SHA256: {firmware_hash}\nLog: {args.log}")

        station = Station(allowed, list_ports.comports, lambda port: upload_unchanged(port, hashes),
                          lambda record: append_log(args.log, record), firmware_hash,
                          allowed_usb=args.allow_usb)
        try:
            station.start()
            while True:
                time.sleep(0.5)
                station.step()
        finally:
            station.summary()
    except KeyboardInterrupt:
        print("\nStopped.")
        return 130
    except (OSError, ValueError, RuntimeError) as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
