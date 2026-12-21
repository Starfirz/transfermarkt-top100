# -*- coding: utf-8 -*-
"""One-click update for the static website data.

Usage:
  python update_web.py            # regenerate web/data.js from existing workbooks + cache
  python update_web.py --refresh  # also rebuild both workbooks first (hits Transfermarkt API)
"""

import os
import subprocess
import sys

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


def run(script, *args):
    cmd = [sys.executable, os.path.join(BASE_DIR, script), *args]
    print(">>", " ".join(cmd), flush=True)
    subprocess.check_call(cmd, cwd=BASE_DIR)


def main():
    refresh = "--refresh" in sys.argv
    if refresh:
        run("build_top100.py")
        run("build_top100_inflation_peak.py")
    run("extract_web_data.py")
    print("\nDone. web/data.js is up to date.")
    print("Next: redeploy the web/ folder with the deployment skill (same site: 37q2bv6s4akx0ybuofz).")


if __name__ == "__main__":
    main()
