import json
import os
import sys
import tempfile
from pathlib import Path


def completed(line):
    fields = line.split()
    return (
        line.endswith(b"\n")
        and len(fields) == 4
        and fields[0] == b"200"
        and fields[1] in (b"+", b"-")
        and fields[2].isdigit()
        and fields[2] != b"0"
        and fields[2] == fields[3]
    )


def publish(events, output):
    # 只追加的匿名记录是累计值的来源，重复运行不会重复累加。
    with events.open("rb") as source:
        total = sum(map(completed, source))
    if output.exists():
        previous = json.loads(output.read_text())["total"]
        if total < previous:
            raise ValueError("下载记录缺失，请先恢复备份")
        if total == previous:
            return
    with tempfile.NamedTemporaryFile(dir=output.parent, delete=False, mode="w") as temp:
        json.dump({"total": total}, temp)
    os.chmod(temp.name, 0o644)
    os.replace(temp.name, output)


if __name__ == "__main__":
    publish(Path(sys.argv[1]), Path(sys.argv[2]))
