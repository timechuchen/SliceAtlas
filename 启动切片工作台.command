#!/bin/bash
set -e
cd -- "$(dirname -- "$0")"

for slice_python in "$PWD/.venv/bin/python" /opt/anaconda3/bin/python "$(command -v python3 || true)"; do
    if [ -x "$slice_python" ] && "$slice_python" -c 'import numpy' >/dev/null 2>&1; then
        exec "$slice_python" app.py "$@"
    fi
done

printf '\n需要 Python 3.10+ 和 NumPy。请在项目目录执行以下命令，然后重新打开启动文件。\n\n'
printf '  python3 -m venv .venv\n  .venv/bin/python -m pip install -r requirements.txt\n\n'
read -r -p "按回车关闭。"
