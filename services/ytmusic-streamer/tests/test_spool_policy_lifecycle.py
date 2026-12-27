"""Exercise the local opt-in and actual pin guard without filesystem mutations."""

from pathlib import Path
from unittest.mock import MagicMock, patch

import ytmusic_lifecycle as lifecycle
import ytmusic_spool_policy as policy
import ytmusic_stream as stream


def test_maintenance_modes_and_pin_guard() -> None:
    data = MagicMock()
    marker = data.__truediv__.return_value
    marker.is_symlink.return_value = False
    marker.is_file.return_value = False
    path = Path("abcdefghijk-HIGH.webm")
    row = policy.Entry(path, 10, 0, 1, 1)
    with (
        patch.object(lifecycle, "DATA_PATH", data),
        patch.object(lifecycle, "YTMUSIC_SPOOL_DIR", Path.cwd()),
        patch.object(policy, "snapshot", return_value=[row]) as scan,
        patch.object(policy, "inspect_entry", return_value=row),
        patch.object(Path, "unlink") as unlink,
    ):
        lifecycle._maintain_spool()
        marker.is_file.return_value = True
        marker.read_bytes.return_value = b"invalid"
        lifecycle._maintain_spool()
        scan.assert_not_called()
        marker.read_bytes.return_value = b"preview\n"
        lifecycle._maintain_spool()
        scan.assert_called_once()
        unlink.assert_not_called()
        marker.read_bytes.return_value = b"apply\n"
        stream._pin_spool_path(path)
        try:
            lifecycle._maintain_spool()
            unlink.assert_not_called()
        finally:
            stream._unpin_spool_path(path)
        lifecycle._maintain_spool()
        unlink.assert_called_once_with()
