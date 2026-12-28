"""Import a legacy costwatch SQLite snapshot into oneUI once."""

import os
import sqlite3
import sys
import tempfile
from pathlib import Path

from ledger_store import DB_PATH


def import_ledger(source):
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    if DB_PATH.exists():
        raise FileExistsError("oneUI 账本已存在，导入已停止")
    source = source.resolve(strict=True)
    fd, filename = tempfile.mkstemp(prefix=".costwatch-import-", dir=DB_PATH.parent)
    os.close(fd)
    temporary = Path(filename)
    try:
        src = sqlite3.connect(source.as_uri() + "?mode=ro", uri=True)
        dst = sqlite3.connect(temporary)
        try:
            src.backup(dst)
            if dst.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise ValueError("账本快照校验失败")
            counts = {table: dst.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                      for table in ("items", "payments", "sync_log", "settings")}
        finally:
            dst.close()
            src.close()
        os.link(temporary, DB_PATH)
        return counts
    finally:
        temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("用法: python3 -B lib/host_tools/import_ledger.py /旧账本/costwatch.db")
    print(import_ledger(Path(sys.argv[1])))
