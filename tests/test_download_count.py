import tempfile
import unittest
from pathlib import Path

from dev_tools.download_count import publish


class DownloadCountTest(unittest.TestCase):
    def test_publish(self):
        with tempfile.TemporaryDirectory() as folder:
            events = Path(folder) / "events"
            output = Path(folder) / "downloads.json"
            events.write_bytes(
                b"200 + 20 20\n200 - 12 12\n200 X 10 10\n206 + 3 3\n"
                b"404 + 15 15\n200 + 4 10\n200 + 0 0\n200 + 7 -\n200 + 8 8"
            )
            for _ in range(2):
                publish(events, output)
                self.assertEqual(output.read_text(), '{"total": 2}')
            with events.open("ab") as stream:
                stream.write(b"\n")
            publish(events, output)
            self.assertEqual(output.read_text(), '{"total": 3}')
            events.write_bytes(b"")
            with self.assertRaises(ValueError):
                publish(events, output)
            self.assertEqual(output.read_text(), '{"total": 3}')
