"""Small, transactional SQLite adapter for the Node 20 agent scripts."""
import json
import os
import sqlite3
import sys
from pathlib import Path


def execute(filename, statements, read_only):
    os.umask(0o077)
    target = Path(filename).as_uri() + "?mode=ro" if read_only else filename
    db = sqlite3.connect(target, timeout=5, uri=read_only)
    db.row_factory = sqlite3.Row
    try:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA synchronous=FULL")
        with db:
            db.execute("BEGIN" if read_only else "BEGIN IMMEDIATE")
            results = []
            for statement in statements:
                cursor = db.execute(statement["sql"], statement.get("params", []))
                rows = [dict(row) for row in cursor]
                if statement.get("require_change") and cursor.rowcount != 1:
                    raise RuntimeError("expected one changed row")
                results.append({"changes": cursor.rowcount, "rows": rows})
            return results
    finally:
        db.close()


if __name__ == "__main__":
    results = execute(sys.argv[1], json.load(sys.stdin), sys.argv[2:] == ["readonly"])
    json.dump(results, sys.stdout, allow_nan=False)
