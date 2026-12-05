import csv
import importlib.util
import io
from pathlib import Path
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest import mock


SPEC = importlib.util.spec_from_file_location("flash_station", Path(__file__).with_name("Flash-Station.py"))
station_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(station_module)


def port(name="COM7", serial="buddy-1", vid=0x303A, pid=0x1001):
    return SimpleNamespace(device=name, serial_number=serial, vid=vid, pid=pid,
                           location="1-1", description="USB", manufacturer="Espressif")


class PortSequence:
    def __init__(self, *snapshots):
        self.snapshots = list(snapshots)
        self.last = []

    def __call__(self):
        if self.snapshots:
            self.last = self.snapshots.pop(0)
        return self.last


class StationTests(unittest.TestCase):
    def setUp(self):
        self.buddy = port()
        self.key = station_module.identity(self.buddy)
        self.log = []
        self.flash = mock.Mock(return_value=0)

    def station(self, snapshots, confirm=lambda _: "RETRY", allowed_usb=None):
        instance = station_module.Station({self.key} if allowed_usb is None else set(), PortSequence(*snapshots),
                                          self.flash, self.log.append, "abc",
                                          sleep=lambda _: None, confirm=confirm, allowed_usb=allowed_usb)
        instance.start()
        return instance

    def test_usb_family_flashes_distinct_unregistered_serials_and_prevents_double_flash(self):
        first = port("COM5", "02:00:00:00:00:01")
        second = port("COM8", "02:00:00:00:00:02")
        instance = self.station([[], [first], [first], [], [],
                                 [second], [second], [], [],
                                 [port("COM9", first.serial_number)]],
                                allowed_usb=(0x303A, 0x1001))
        for _ in range(3):
            instance.step()
        self.assertEqual(self.flash.call_args_list, [mock.call("COM5"), mock.call("COM8")])
        self.assertEqual([row["serial"] for row in self.log],
                         [first.serial_number, second.serial_number])
        self.assertEqual((instance.success_count, instance.failed_count), (2, 0))

    def test_usb_family_rejects_other_ids_missing_serial_and_multiple_new_ports(self):
        snapshots = [[], [port(vid=0x1234)], [], [port(pid=0x0001)], [],
                     [port(serial=None)], [], [port(serial="   ")], [],
                     [self.buddy, port("COM8", "other")]]
        instance = self.station(snapshots, allowed_usb=(0x303A, 0x1001))
        for _ in range(9):
            instance.step()
        self.flash.assert_not_called()

    def test_usb_family_initial_buddy_is_ignored_then_flashed_after_replug(self):
        instance = self.station([[self.buddy], [self.buddy], [], [port("COM8")],
                                 [port("COM8")], [], []],
                                allowed_usb=(0x303A, 0x1001))
        instance.step()
        self.flash.assert_not_called()
        instance.step()
        instance.step()
        self.flash.assert_called_once_with("COM8")

    def test_duplicate_serial_during_stabilisation_is_rejected_in_both_modes(self):
        initial = port("COM3", "other")
        changed = port("COM3", self.buddy.serial_number)
        for allowed_usb in (None, (0x303A, 0x1001)):
            with self.subTest(allowed_usb=allowed_usb):
                instance = self.station([[initial], [initial, self.buddy], [changed, self.buddy]],
                                        allowed_usb=allowed_usb)
                instance.step()
        self.flash.assert_not_called()

    def test_usb_family_failure_still_requires_controlled_retry(self):
        self.flash.return_value = 1
        instance = self.station([[], [self.buddy], [self.buddy], [], [],
                                 [port("COM8")], [port("COM8")], [port("COM8")]],
                                confirm=lambda _: "no", allowed_usb=(0x303A, 0x1001))
        instance.step()
        instance.step()
        self.flash.assert_called_once_with("COM7")
        self.assertEqual(instance.failed_count, 1)

    def test_usb_authorisation_cli_validation(self):
        self.assertEqual(station_module.parse_usb_id("303a:1001"), (0x303A, 0x1001))
        for extra in ([], ["--allow-usb", "303A"],
                      ["--allow-usb", "0x303A:1001"],
                      ["--allow-usb", "303A:1001", "--allowlist", "allow.csv"]):
            with self.subTest(extra=extra), \
                 mock.patch.object(sys, "argv", ["Flash-Station.py", "--auto"] + extra), \
                 mock.patch.object(station_module, "run_script") as build, \
                 mock.patch("sys.stderr", new_callable=io.StringIO):
                with self.assertRaises(SystemExit) as result:
                    station_module.main()
                self.assertEqual(result.exception.code, 2)
                build.assert_not_called()

    def test_usb_family_main_needs_no_csv_and_reports_warning(self):
        with tempfile.TemporaryDirectory() as directory:
            args = ["Flash-Station.py", "--auto", "--allow-usb", "303A:1001",
                    "--log", str(Path(directory) / "log.csv")]
            with mock.patch.object(sys, "argv", args), \
                 mock.patch.object(station_module, "run_script", return_value=0) as build, \
                 mock.patch.object(station_module, "image_hashes", return_value={"firmware.bin": "abc"}), \
                 mock.patch.object(station_module, "read_allowlist") as read_allowlist, \
                 mock.patch.object(station_module.Station, "start", side_effect=KeyboardInterrupt), \
                 mock.patch("sys.stdout", new_callable=io.StringIO) as output:
                self.assertEqual(station_module.main(), 130)
                self.assertIn("VID/PID does not prove", output.getvalue())
            build.assert_called_once_with()
            read_allowlist.assert_not_called()

    def test_new_authorised_device_success_disconnect_and_wait(self):
        instance = self.station([[], [self.buddy], [self.buddy], [], [], []])
        instance.step()
        instance.step()
        self.flash.assert_called_once_with("COM7")
        self.assertEqual((instance.success_count, instance.failed_count), (1, 0))
        self.assertEqual(self.log[0]["flash"], "SUCCESS")
        self.assertEqual(self.log[0]["boot_verification"], "NOT_VERIFIED")
        self.assertEqual(self.log[0]["firmware_sha256"], "abc")

    def test_initial_device_and_renumbering_are_never_flashed(self):
        instance = self.station([[self.buddy], [port("COM9")], []])
        instance.step()
        instance.step()
        self.flash.assert_not_called()

    def test_windows_non_candidate_ports_do_not_block_initial_buddy_replug(self):
        windows_ports = [port("COM1", serial=None, vid=None, pid=None),
                         port("COM3", serial=None, vid=None, pid=None),
                         port("COM4", serial=None, vid=None, pid=None)]
        for allowed_usb in (None, (0x303A, 0x1001)):
            with self.subTest(allowed_usb=allowed_usb):
                flash = mock.Mock(return_value=0)
                instance = self.station([windows_ports + [self.buddy],
                                         windows_ports + [self.buddy], windows_ports,
                                         windows_ports + [self.buddy],
                                         windows_ports + [self.buddy], windows_ports, windows_ports,
                                         windows_ports + [port("COM9")]],
                                        allowed_usb=allowed_usb)
                instance.flash = flash
                instance.step()
                flash.assert_not_called()
                instance.step()
                instance.step()
                flash.assert_called_once_with("COM7")
                instance.step()
                flash.assert_called_once_with("COM7")

    def test_non_candidate_arrival_does_not_block_candidate_or_stabilisation(self):
        unrelated = port("COM2", vid=0x1234)
        bluetooth = port("COM3", serial=None, vid=None, pid=None)
        for allowed_usb in (None, (0x303A, 0x1001)):
            with self.subTest(allowed_usb=allowed_usb):
                flash = mock.Mock(return_value=0)
                instance = self.station([[], [unrelated], [unrelated, self.buddy],
                                         [unrelated, self.buddy, bluetooth],
                                         [unrelated, bluetooth], [unrelated, bluetooth]],
                                        allowed_usb=allowed_usb)
                instance.flash = flash
                instance.step()
                flash.assert_not_called()
                instance.step()
                flash.assert_called_once_with("COM7")

    def test_candidate_without_serial_does_not_disable_session_permanently(self):
        unidentified = port(serial=None)
        instance = self.station([[unidentified], [unidentified], [], [unidentified], [],
                                 [self.buddy], [self.buddy], [], []],
                                allowed_usb=(0x303A, 0x1001))
        instance.step()
        instance.step()
        instance.step()
        self.flash.assert_not_called()
        instance.step()
        instance.step()
        self.flash.assert_called_once_with("COM7")

    def test_unknown_missing_serial_and_simultaneous_devices_rejected(self):
        unknown = port(serial="other")
        no_serial = port("COM8", serial=None)
        instance = self.station([[], [unknown], [], [no_serial], [],
                                 [self.buddy, port("COM9", serial="other")]])
        for _ in range(5):
            instance.step()
        self.flash.assert_not_called()

    def test_rejected_device_must_be_removed_before_a_new_candidate(self):
        unknown = port("COM8", serial="other")
        instance = self.station([[], [unknown], [unknown, self.buddy]])
        instance.step()
        instance.step()
        self.flash.assert_not_called()

    def test_failure_does_not_retry_until_replug_and_confirmation(self):
        self.flash.side_effect = [1, 0]
        instance = self.station([[], [self.buddy], [self.buddy], [], [],
                                 [], [port("COM8")], [port("COM8")],
                                 [port("COM8")], [], []],
                                confirm=lambda _: "RETRY")
        instance.step()
        instance.step()
        instance.step()
        self.assertEqual(self.flash.call_args_list, [mock.call("COM7"), mock.call("COM8")])
        self.assertEqual((instance.success_count, instance.failed_count), (1, 1))
        self.assertEqual([row["flash"] for row in self.log], ["FAILED", "SUCCESS"])

    def test_failed_retry_requires_explicit_confirmation(self):
        self.flash.return_value = 1
        instance = self.station([[], [self.buddy], [self.buddy], [], [],
                                 [self.buddy], [self.buddy], [self.buddy]],
                                confirm=lambda _: "no")
        instance.step()
        instance.step()
        self.flash.assert_called_once()

    def test_disconnect_during_flash_is_failure_and_station_continues(self):
        self.flash.return_value = 2
        instance = self.station([[], [self.buddy], [self.buddy], [], [], []])
        instance.step()
        instance.step()
        self.assertEqual(self.log[0]["flash"], "FAILED")
        self.assertIn("exit code 2", self.log[0]["error"])
        self.flash.assert_called_once()

    def test_reenumeration_during_and_after_flash_does_not_reflash(self):
        instance = self.station([[], [self.buddy], [self.buddy], [],
                                 [port("COM9")], [port("COM9")], [], [],
                                 [port("COM10")]])
        instance.step()
        instance.step()
        self.flash.assert_called_once()
        self.assertEqual(instance.success_count, 1)

    def test_stabilisation_detects_another_device(self):
        instance = self.station([[], [self.buddy], [self.buddy, port("COM8", "other")]])
        instance.step()
        self.flash.assert_not_called()

    def test_interrupt_records_failed_attempt_and_propagates(self):
        self.flash.side_effect = KeyboardInterrupt
        instance = self.station([[], [self.buddy], [self.buddy]])
        with self.assertRaises(KeyboardInterrupt):
            instance.step()
        self.assertEqual(instance.failed_count, 1)
        self.assertIn("Interrupted", self.log[0]["error"])
        self.assertEqual(self.log[0]["boot_verification"], "NOT_VERIFIED")

    def test_csv_is_persistent_and_contains_distinct_results(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "flash.csv"
            station_module.prepare_log(log)
            for result in ("SUCCESS", "FAILED"):
                station_module.append_log(log, {"port": "COM7", "flash": result,
                                                "boot_verification": "NOT_VERIFIED"})
            with log.open(newline="", encoding="utf-8") as file:
                rows = list(csv.DictReader(file))
            self.assertEqual([row["flash"] for row in rows], ["SUCCESS", "FAILED"])
            self.assertTrue(all(row["boot_verification"] == "NOT_VERIFIED" for row in rows))
            log.write_text("wrong,header\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                station_module.prepare_log(log)

    def test_allowlist_requires_unique_serial_and_exact_ids(self):
        with tempfile.TemporaryDirectory() as directory:
            allowlist = Path(directory) / "allow.csv"
            allowlist.write_text("vid,pid,serial\n303A,1001,buddy-1\n", encoding="utf-8")
            self.assertEqual(station_module.read_allowlist(allowlist), {self.key})
            allowlist.write_text("vid,pid,serial\n303A,1001,buddy-1\n303A,0002,buddy-1\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                station_module.read_allowlist(allowlist)

    def test_main_builds_once_and_stops_cleanly(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            allowlist = directory / "allow.csv"
            allowlist.write_text("vid,pid,serial\n303A,1001,buddy-1\n", encoding="utf-8")
            firmware = directory / "firmware.bin"
            firmware.write_bytes(b"firmware")
            (directory / "bootloader.bin").write_bytes(b"bootloader")
            (directory / "partitions.bin").write_bytes(b"partitions")
            args = ["Flash-Station.py", "--auto", "--allowlist", str(allowlist),
                    "--log", str(directory / "log.csv")]
            with mock.patch.object(sys, "argv", args), \
                 mock.patch.object(station_module, "FIRMWARE", firmware), \
                 mock.patch.object(station_module, "run_script", return_value=0) as build, \
                 mock.patch.object(station_module.Station, "start", side_effect=KeyboardInterrupt), \
                 mock.patch("sys.stdout", new_callable=io.StringIO):
                self.assertEqual(station_module.main(), 130)
            build.assert_called_once_with()

    def test_changed_build_image_is_not_uploaded(self):
        with tempfile.TemporaryDirectory() as directory:
            directory = Path(directory)
            for name in station_module.IMAGES:
                (directory / name).write_bytes(b"original")
            with mock.patch.object(station_module, "FIRMWARE", directory / "firmware.bin"), \
                 mock.patch.object(station_module, "run_script") as upload:
                hashes = station_module.image_hashes()
                (directory / "partitions.bin").write_bytes(b"changed")
                with self.assertRaisesRegex(OSError, "images changed"):
                    station_module.upload_unchanged("COM7", hashes)
                upload.assert_not_called()

    def test_main_build_failure_prevents_enumeration(self):
        with tempfile.TemporaryDirectory() as directory:
            allowlist = Path(directory) / "allow.csv"
            allowlist.write_text("vid,pid,serial\n303A,1001,buddy-1\n", encoding="utf-8")
            args = ["Flash-Station.py", "--auto", "--allowlist", str(allowlist),
                    "--log", str(Path(directory) / "log.csv")]
            with mock.patch.object(sys, "argv", args), \
                 mock.patch.object(station_module, "run_script", return_value=1) as build, \
                 mock.patch.object(station_module.Station, "start") as start, \
                 mock.patch("sys.stdout", new_callable=io.StringIO), \
                 mock.patch("sys.stderr", new_callable=io.StringIO):
                self.assertEqual(station_module.main(), 1)
            build.assert_called_once_with()
            start.assert_not_called()

    @unittest.skipUnless(sys.platform == "win32", "Windows job objects")
    def test_windows_job_runs_child(self):
        self.assertEqual(station_module.run_in_job([sys.executable, "-c", "pass"]), 0)

    @unittest.skipUnless(sys.platform == "win32", "Windows job objects")
    def test_interrupt_stops_job_descendants(self):
        with tempfile.TemporaryDirectory() as directory:
            started = Path(directory) / "started"
            finished = Path(directory) / "finished"
            real_popen = station_module.subprocess.Popen

            def launch(*args, **kwargs):
                process = real_popen(*args, **kwargs)
                real_wait = process.wait

                def interrupt_once(*wait_args, **wait_kwargs):
                    deadline = time.monotonic() + 10
                    while not started.exists():
                        if time.monotonic() >= deadline:
                            raise RuntimeError("Child did not start")
                        time.sleep(0.02)
                    process.wait = real_wait
                    raise KeyboardInterrupt

                process.wait = interrupt_once
                return process

            script = ("from pathlib import Path; import time; "
                      f"Path({str(started)!r}).write_text('started'); "
                      "time.sleep(2); "
                      f"Path({str(finished)!r}).write_text('finished')")
            with mock.patch.object(station_module.subprocess, "Popen", side_effect=launch):
                with self.assertRaises(KeyboardInterrupt):
                    station_module.run_in_job([sys.executable, "-c", script])
            time.sleep(2.2)
            self.assertFalse(finished.exists(), "descendant survived Ctrl+C cleanup")


if __name__ == "__main__":
    unittest.main()
