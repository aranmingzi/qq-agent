#!/bin/bash
# AutoDL 4090 上的一键环境准备 + 数据预处理
# 在实例里执行： bash setup_train.sh
set -e

ROOT=/root/autodl-tmp
GSV=$ROOT/GPT-SoVITS-v2pro-20250604
DATA=$ROOT/train-packs-clean

echo "===== 0. 环境检查 ====="
nvidia-smi --query-gpu=name,memory.total --format=csv,noheader
python -V
python -c "import torch; print('torch', torch.__version__, 'cuda', torch.cuda.is_available())"

echo "===== 1. 依赖 ====="
pip install -q funasr modelscope librosa soundfile faiss-cpu 2>&1 | tail -3 || true

echo "===== 2. 数据就位检查 ====="
ls -d "$GSV" 2>/dev/null || { echo "缺 GPT-SoVITS 目录"; exit 1; }
ls -d "$DATA" 2>/dev/null || { echo "缺 train-packs-clean"; exit 1; }
for v in march7 sparkle liuying robin xiadie hutao nahida ayaka; do
  n=$(ls "$DATA/data/$v"/*.wav 2>/dev/null | wc -l)
  echo "  $v: $n wav"
done

echo "===== 3. 预处理 1/4：text ====="
cd "$GSV"
python GPT_SoVITS/prepare_datasets/1-get-text.py \
  --inp_text "$DATA/$v.list" \
  --inp_wav_dir "$DATA/data/$v" \
  --opt_dir "$ROOT/exp/$v" 2>&1 | tail -5 || echo "（用法需按实际脚本参数调整）"

echo "===== 完成 ====="
echo "下一步：确认参数后跑 2-get-hubert / 2-get-sv / 3-get-semantic"
