from __future__ import annotations

import json
import sys


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if args and args[0] == "version":
        print(json.dumps({"engine": "auditrich", "richVersion": "15.1.0"}))
        return 0
    print(json.dumps({"errorCode": "UNKNOWN_COMMAND", "usage": "version"}), file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
