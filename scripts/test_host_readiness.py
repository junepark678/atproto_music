import contextlib
import importlib.util
import io
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location(
    "hostcheck", Path(__file__).with_name("check-host-readiness.py")
)
hostcheck = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hostcheck)


class Result:
    def __init__(self, stdout="", stderr="", returncode=0):
        self.stdout, self.stderr, self.returncode = stdout, stderr, returncode


class HostReadinessTests(unittest.TestCase):
    def fixture(
        self,
        *,
        listener_files=None,
        command=None,
        absent=True,
        path_tools=None,
        node_exists=True,
        pidfd_raise=False,
        environ=None,
    ):
        calls = []

        def run(args, **kwargs):
            calls.append(args)
            if args[0] == "/usr/bin/node":
                self.assertEqual(kwargs["env"], {"PATH": "/usr/bin:/bin", "LANG": "C", "LC_ALL": "C"})
            if command:
                return command(args)
            if args[0] == "/usr/bin/node" and "-p" in args:
                return Result("26.12.0")
            if args[0] == "systemctl":
                return Result("261")
            return Result()

        def lstat(p):
            if not absent:
                raise OSError("permission denied")
            raise FileNotFoundError()

        def reader(p):
            if listener_files is None:
                raise OSError("proc unavailable")
            return listener_files.get(p.name)

        which = lambda n: (
            path_tools
            or {
                "systemd-analyze": "/usr/bin/systemd-analyze",
                "node": "/usr/bin/node",
                "npm": "/usr/bin/npm",
                "git": "/usr/bin/git",
            }
        ).get(n)

        def pidfd():
            if pidfd_raise:
                raise OSError("unsupported")

        checks, paths = hostcheck.check_host(
            run=run,
            exists=lambda p: node_exists,
            lstat=lstat,
            which=which,
            system=lambda: "Linux",
            proc=Path("/fake/proc"),
            reader=reader,
            home=Path("/candidate"),
            environ=environ or {},
            pidfd_check=pidfd,
        )
        return checks, paths, calls

    def test_clean_candidate_passes_and_checks_both_node_probes(self):
        table = "sl local_address rem_address st\n"
        checks, paths, calls = self.fixture(listener_files={"tcp": table, "tcp6": table})
        self.assertEqual([args[1] for args in calls if args[0] == "/usr/bin/node"], ["-p", "-e"])
        self.assertIn(
            ("prospective paths", "PASS", "standard release/config/state destinations appear absent"), checks
        )
        self.assertFalse([c for c in checks if c[1] == "FAIL"])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(hostcheck.main([], observations=lambda: (checks, paths)), 0)

    def test_injected_tcp_tables_no_network_or_socket_usage(self):
        header = "sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n"
        v4 = header + "0: 0100027F:22B8 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 1\n"
        checks, _, calls = self.fixture(listener_files={"tcp": v4, "tcp6": header})
        self.assertEqual(
            hostcheck.listener_state(lambda p: {"tcp": v4, "tcp6": header}[p.name], Path("/fake")), True
        )
        self.assertFalse(any("connect" in str(c).lower() for c in calls))
        source = Path(hostcheck.__file__).read_text()
        self.assertNotIn("socket.socket", source)
        self.assertNotIn("connect_ex", source)
        self.assertTrue(any(n == "127.2.0.1:8888" and s == "FAIL" for n, s, _ in checks))

    def test_unknown_proc_is_warn_and_empty_candidate_passes(self):
        checks, _, _ = self.fixture(listener_files=None)
        self.assertTrue(any(n == "127.2.0.1:8888" and s == "WARN" for n, s, _ in checks))
        self.assertTrue(any(n == "prospective paths" and s == "PASS" for n, s, _ in checks))

    def test_missing_tools_and_node_are_failures_and_python_pidfd_is_only_observation(self):
        checks, _, _ = self.fixture(
            path_tools={"systemd-analyze": None, "node": None, "npm": None, "git": None},
            node_exists=False,
            pidfd_raise=True,
        )
        self.assertTrue(any(n == "PATH node" and s == "FAIL" for n, s, _ in checks))
        self.assertTrue(
            all(any(n == tool and s == "FAIL" for n, s, _ in checks) for tool in ("Node", "git", "npm"))
        )
        self.assertTrue(any(n == "Python pidfd" and s == "WARN" for n, s, _ in checks))

    def test_systemd_unknown_directive_warning_fails_even_with_zero_exit(self):
        def command(args):
            if args[0] == "/usr/bin/systemd-analyze":
                return Result(stderr="Unknown lvalue x in section Service", returncode=0)
            if args[0] == "/usr/bin/node" and "-p" in args:
                return Result("26.12.0")
            if args[0] == "systemctl":
                return Result("261")
            return Result()

        checks, _, _ = self.fixture(command=command, listener_files={"tcp": "h\n", "tcp6": "h\n"})
        self.assertTrue(any(n == "systemd units" and s == "FAIL" for n, s, _ in checks))

    def test_sqlite_probe_exception_and_inaccessible_paths_report_failure_without_traceback(self):
        def command(args):
            if args[0] == "/usr/bin/node" and "-p" in args:
                return Result("26.12.0")
            if args[0] == "/usr/bin/node":
                raise OSError("sqlite probe failed")
            if args[0] == "systemctl":
                return Result("261")
            return Result()

        checks, _, _ = self.fixture(
            command=command, absent=False, listener_files={"tcp": "h\n", "tcp6": "h\n"}
        )
        self.assertTrue(any(n == "Node" and s == "FAIL" for n, s, _ in checks))
        self.assertTrue(any(n == "prospective paths" and s == "WARN" for n, s, _ in checks))

    def test_malformed_listener_tables_are_unknown(self):
        for table in ("", "header\nmalformed\n", "sl local_address rem_address st\nmalformed\n"):
            self.assertIsNone(hostcheck.listener_state(lambda p, value=table: value, Path("/fake")))

    def test_deployment_artifacts_are_checked_with_lstat(self):
        checks, paths, _ = self.fixture()
        for suffix in (
            "atmusic.socket",
            "atmusic-deploy.service",
            "atmusic-deploy.timer",
            "secrets.json",
            "atmusic.db-wal",
            "atmusic.db-shm",
            "atmusic.db-journal",
        ):
            self.assertTrue(any(p.name == suffix for p in paths), suffix)

        def occupied(path):
            if path.name == "atmusic.socket":
                return object()
            raise FileNotFoundError()

        checks, _ = hostcheck.check_host(
            run=lambda *a, **k: Result("261"),
            exists=lambda p: False,
            lstat=occupied,
            which=lambda n: None,
            reader=lambda p: "",
            home=Path("/candidate"),
            environ={},
            pidfd_check=lambda: None,
        )
        self.assertTrue(any(n == "prospective paths" and s == "FAIL" for n, s, _ in checks))

    def test_empty_xdg_settings_use_installer_defaults(self):
        _, paths, _ = self.fixture(environ={"XDG_CONFIG_HOME": "", "XDG_STATE_HOME": ""})
        self.assertIn(Path("/candidate/.config/atmusic/atmusic.env"), paths)
        self.assertIn(Path("/candidate/.local/state/atmusic/atmusic.db"), paths)

    def test_unreadable_ancestor_preserves_report_and_warns_about_disk(self):
        checks, paths, _ = self.fixture(absent=False)

        def inaccessible(path):
            if path == paths[1]:
                raise FileNotFoundError()
            raise PermissionError("cannot inspect parent")

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = hostcheck.main(
                ["--release-bytes", "1"],
                observations=lambda: (checks, paths),
                stat=inaccessible,
            )
        self.assertEqual(code, 0)
        self.assertIn("WARN prospective paths", out.getvalue())
        self.assertIn("WARN combined disk estimate", out.getvalue())
        self.assertIn("cannot inspect parent", out.getvalue())

    def test_cli_rejects_negative_estimates(self):
        out = io.StringIO()
        with contextlib.redirect_stderr(out), self.assertRaises(SystemExit) as e:
            hostcheck.main(["--state-bytes", "-1"], observations=lambda: ([], []))
        self.assertEqual(e.exception.code, 2)

    def test_disk_estimates_sum_shared_destinations_and_fail_with_reserve(self):
        paths = [
            Path("/release/current"),
            Path("/release/releases"),
            Path("/config/unit"),
            Path("/config/env"),
            Path("/config/key"),
            Path("/state/db"),
            Path("/state/backups"),
            Path("/state/imports"),
            Path("/state/revocations"),
        ]

        def stat(p):
            if p not in (Path("/release"), Path("/state")):
                raise FileNotFoundError()
            return type("S", (), {"st_dev": 1})()

        def statvfs(p):
            return type("V", (), {"f_bavail": 100, "f_frsize": 1})()

        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = hostcheck.main(
                ["--release-bytes", "1", "--state-bytes", "2"],
                observations=lambda: ([], paths),
                stat=stat,
                statvfs=statvfs,
            )
        self.assertEqual(code, 1)
        self.assertIn("release+state+2 GiB reserve=2147483651 bytes", out.getvalue())

    def test_split_filesystems_check_each_destination_and_reserve(self):
        paths = [
            Path("/release/current"),
            Path("/release/releases"),
            Path("/config/unit"),
            Path("/config/env"),
            Path("/config/key"),
            Path("/state/db"),
            Path("/state/backups"),
            Path("/state/imports"),
            Path("/state/revocations"),
        ]

        def stat(p):
            if p not in (Path("/release"), Path("/state")):
                raise FileNotFoundError()
            return type("S", (), {"st_dev": 1 if str(p) == "/release" else 2})()

        statvfs = lambda p: type("V", (), {"f_bavail": hostcheck.RESERVE + 10, "f_frsize": 1})()
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = hostcheck.main(
                ["--release-bytes", "5", "--state-bytes", "6"],
                observations=lambda: ([], paths),
                stat=stat,
                statvfs=statvfs,
            )
        self.assertEqual(code, 0)
        self.assertIn("release disk estimate", out.getvalue())
        self.assertIn("state disk estimate", out.getvalue())


if __name__ == "__main__":
    unittest.main()
