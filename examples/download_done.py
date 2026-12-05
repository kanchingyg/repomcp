#!/usr/bin/env python3
"""Check whether a download folder has stopped growing (i.e. the download is done)."""
import argparse, os, time


def folder_size(path):
    total = 0
    for root, _, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def main():
    p = argparse.ArgumentParser(description="Report whether a download folder stopped growing")
    p.add_argument("folder", help="download folder to watch")
    p.add_argument("--wait", type=int, default=5, help="seconds between the two size checks")
    a = p.parse_args()
    first = folder_size(a.folder)
    time.sleep(a.wait)
    second = folder_size(a.folder)
    print("still downloading" if second > first else "done", f"({first} -> {second} bytes)")


if __name__ == "__main__":
    main()
