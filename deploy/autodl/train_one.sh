#!/bin/bash
# AutoDL 4090：GPT-SoVITS 训练（v2ProPlus / v4）
#
# 关键事实（已核对源码）：
#   · prepare_datasets/*.py 读 **环境变量**（inp_text / inp_wav_dir / opt_dir / exp_name ...）
#   · s1_train.py / s2_train.py 只接受 `-c <config>`，epochs/batch 全在 JSON/YAML 里
#   · v2ProPlus 底模：s2Gv2ProPlus.pth + configs/s2v2ProPlus.json
#
# 用法：
#   VOICE=sparkle EPOCHS_S2=30 EPOCHS_S1=15 BATCH=8 bash train_one.sh
#
set -e

ROOT=/root/autodl-tmp
GSV=$ROOT/GPT-SoVITS-v2pro-20250604
DATA=$ROOT/train-packs-clean
VOICE=${VOICE:?需要 VOICE=角色名}
EPOCHS_S2=${EPOCHS_S2:-20}
EPOCHS_S1=${EPOCHS_S1:-12}
BATCH=${BATCH:-8}
EXP=$ROOT/exp/$VOICE
LIST=$DATA/$VOICE.list
WAVS=$DATA/data/$VOICE
LOGDIR=$ROOT/logs
mkdir -p "$EXP" "$LOGDIR"

N=$(ls "$WAVS"/*.wav 2>/dev/null | wc -l)
echo "===== $VOICE : $N 条 ====="
[ "$N" -lt 8 ] && { echo "样本太少"; exit 1; }

cd "$GSV"

# ── 预处理（环境变量驱动）──────────────────────────────
export inp_text="$LIST" inp_wav_dir="$WAVS" opt_dir="$EXP" exp_name="$VOICE"
export i_part=0 all_parts=1 CUDA_VISIBLE_DEVICES=0
export bert_pretrained_dir="GPT_SoVITS/pretrained_models/chinese-roberta-wwm-ext-large"
export cnhuhbert_base_dir="GPT_SoVITS/pretrained_models/chinese-hubert-base"
export sv_path="GPT_SoVITS/pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt"
export pretrained_s2G="GPT_SoVITS/pretrained_models/v2Pro/s2Gv2ProPlus.pth"
export s2config_path="GPT_SoVITS/configs/s2v2ProPlus.json"

echo "--- [1/4] text 特征"
python GPT_SoVITS/prepare_datasets/1-get-text.py 2>&1 | tail -3
echo "--- [2/4] hubert + 32k"
python GPT_SoVITS/prepare_datasets/2-get-hubert-wav32k.py 2>&1 | tail -3
echo "--- [3/4] 说话人嵌入"
python GPT_SoVITS/prepare_datasets/2-get-sv.py 2>&1 | tail -3
echo "--- [4/4] semantic"
python GPT_SoVITS/prepare_datasets/3-get-semantic.py 2>&1 | tail -3

echo "--- 产物："
ls "$EXP" | head -12

# ── 生成角色专属 config（改 epochs / batch / 路径）────────
python - "$VOICE" "$EXP" "$EPOCHS_S2" "$BATCH" <<'PY'
import json, sys, os
voice, exp, ep, bs = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
base = 'GPT_SoVITS/configs/s2v2ProPlus.json'
cfg = json.load(open(base, encoding='utf-8'))
cfg['train']['epochs'] = ep
cfg['train']['batch_size'] = bs
cfg['train']['save_every_epoch'] = max(1, ep // 5)
cfg['train']['if_save_every_weights'] = True
cfg['data']['exp_dir'] = os.path.join(exp, 'logs_s2')
cfg['s2_ckpt_dir'] = os.path.join(exp, 'logs_s2')
cfg['save_weight_dir'] = 'SoVITS_weights_v2ProPlus'
cfg['name'] = voice
out = os.path.join(exp, 's2_%s.json' % voice)
json.dump(cfg, open(out, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
print('写出', out, 'epochs=%d batch=%d' % (ep, bs))
PY

echo "--- s2（SoVITS）训练开始，$EPOCHS_S2 epochs"
export train_semantic_path=$EXP/6-name2semantic.tsv
export train_phoneme_path=$EXP/2-name2text.txt
python GPT_SoVITS/s2_train.py -c "$EXP/s2_$VOICE.json" 2>&1 | tee "$LOGDIR/$VOICE-s2.log" | tail -25

echo "--- s1（GPT）训练开始，$EPOCHS_S1 epochs"
python - "$VOICE" "$EXP" "$EPOCHS_S1" <<'PY'
import yaml, sys, os
voice, exp, ep = sys.argv[1], sys.argv[2], int(sys.argv[3])
src = 'GPT_SoVITS/configs/s1longer-v2.yaml'
cfg = yaml.safe_load(open(src, encoding='utf-8'))
cfg.setdefault('train', {})
cfg['train']['epochs'] = ep
cfg['train']['batch_size'] = 6
cfg['train']['save_every_n_epoch'] = max(1, ep // 5)
cfg['pretrained_s1'] = 'GPT_SoVITS/pretrained_models/s1v3.ckpt'
out = os.path.join(exp, 's1_%s.yaml' % voice)
yaml.safe_dump(cfg, open(out, 'w', encoding='utf-8'), allow_unicode=True)
print('写出', out)
PY
python GPT_SoVITS/s1_train.py -c "$EXP/s1_$VOICE.yaml" 2>&1 | tee "$LOGDIR/$VOICE-s1.log" | tail -25

echo "===== $VOICE 完成 ====="
find "$ROOT" -newermt '-6 hours' \( -name "*.ckpt" -o -name "*.pth" \) 2>/dev/null | head -10
