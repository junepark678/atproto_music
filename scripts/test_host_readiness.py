import importlib.util
import unittest
from pathlib import Path

SPEC = importlib.util.spec_from_file_location('hostcheck', Path(__file__).with_name('check-host-readiness.py'))
hostcheck = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(hostcheck)


class Result:
    def __init__(self, stdout='', stderr='', returncode=0):
        self.stdout, self.stderr, self.returncode = stdout, stderr, returncode


class HostReadinessTests(unittest.TestCase):
    def run_check(self, *, present=True, command=None, py=True, osname='Linux'):
        def run(args, **kwargs):
            if command:
                return command(args)
            if args[0] == '/usr/bin/node' and '-p' in args:
                return Result('26.12.0')
            if args[0] == '/usr/bin/node':
                return Result()
            if args[0] == 'systemctl':
                return Result('261')
            return Result()
        found = lambda name: {'systemd-analyze': '/usr/bin/systemd-analyze', 'node': '/usr/bin/node', 'npm': None, 'git': '/usr/bin/git'}.get(name)
        return hostcheck.check_host(run=run, exists=lambda p: present, which=found,
                                    system=lambda: osname, proc=Path('/nonexistent'))

    def test_successful_observations_and_version_probe(self):
        results = self.run_check()
        self.assertIn(('Node', 'PASS', '26.12.0; node:sqlite DatabaseSync/backup/STRICT/WAL/JSON probe passed'), results)

    def test_missing_exact_node_is_failure_and_does_not_run_it(self):
        calls = []
        def run(args, **kwargs):
            calls.append(args)
            return Result('261')
        results = self.run_check(present=False, command=run)
        self.assertTrue(any(name == 'Node' and status == 'FAIL' for name, status, _ in results))
        self.assertFalse(any(args[0] == '/usr/bin/node' for args in calls))

    def test_old_node_sqlite_failure_and_tool_failure_are_reported(self):
        def run(args, **kwargs):
            if args[0] == '/usr/bin/node' and '-p' in args:
                return Result('20.0.0')
            return Result(returncode=1, stderr='missing')
        results = self.run_check(command=run)
        self.assertTrue(any(name == 'Node' and status == 'FAIL' for name, status, _ in results))
        self.assertTrue(any(name == 'systemd units' and status == 'FAIL' for name, status, _ in results))

    def test_unknown_manager_and_non_linux_are_not_claimed_pass(self):
        def run(args, **kwargs):
            if args[0] == 'systemctl':
                return Result(returncode=1)
            if args[0] == '/usr/bin/node' and '-p' in args:
                return Result('26.12.0')
            return Result()
        results = self.run_check(command=run, osname='FreeBSD')
        self.assertTrue(any(name == 'Linux' and status == 'FAIL' for name, status, _ in results))
        self.assertTrue(any(name == 'systemd features' and status == 'WARN' for name, status, _ in results))


if __name__ == '__main__':
    unittest.main()
