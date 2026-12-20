import { setup, RUNNER_HASH, RUNNER_URL } from "./setups.js";

/** Programs for a GPU that open in the browser. Fixed text like every other setup. */

/** Files stay on a kept disk when there is one, else on the machine. */
const STORE = `
store=/root/noderune
if mountpoint -q /workspace; then store=/workspace/noderune; fi
mkdir -p "$store"`;

/** Download once. A file that is there under its real name was already checked. */
const FETCH = `
fetch() {
  [ -f "$3" ] && return
  mkdir -p "$(dirname "$3")"
  curl -fsSL --retry 5 -C - -o "$3.part" "$1"
  echo "$2  $3.part" | sha256sum -c - || { rm -f "$3.part"; return 1; }
  mv "$3.part" "$3"
}`;

const Z_IMAGE =
  "https://huggingface.co/Comfy-Org/Z-Image-Turbo/resolve/6fc90a3b1b653e935a0d175e260736de25b84df5/split_files";

export const COMFYUI = setup(
  `${STORE}
${FETCH}
step "Installing ComfyUI"
git clone --depth 1 --branch v0.49.0 https://github.com/Comfy-Org/ComfyUI /opt/comfyui
# Keep the PyTorch of the image: the newest one may not fit this machine's driver.
pip freeze | grep -iE '^(torch|torchvision|torchaudio)==' > /opt/noderune/keep.txt
grep -q '^torchaudio' /opt/noderune/keep.txt || sed -n 's/^torch==/torchaudio==/p' /opt/noderune/keep.txt >> /opt/noderune/keep.txt
pip install -q --extra-index-url https://download.pytorch.org/whl/cu128 -c /opt/noderune/keep.txt -r /opt/comfyui/requirements.txt
step "Downloading the image model, 21 GB"
m="$store/comfyui/models"
fetch ${Z_IMAGE}/diffusion_models/z_image_turbo_bf16.safetensors 2407613050b809ffdff18a4ac99af83ea6b95443ecebdf80e064a79c825574a6 "$m/diffusion_models/z_image_turbo_bf16.safetensors" &
first=$!
fetch ${Z_IMAGE}/text_encoders/qwen_3_4b.safetensors 6c671498573ac2f7a5501502ccce8d2b08ea6ca2f661c458e708f36b36edfc5a "$m/text_encoders/qwen_3_4b.safetensors"
fetch ${Z_IMAGE}/vae/ae.safetensors afc8e28272cd15db3919bacdb6918ce9c1ed22e96cb12c4d5ed0fba823529e38 "$m/vae/ae.safetensors"
wait "$first"
step "Starting ComfyUI"
mkdir -p "$store/comfyui/output" "$store/comfyui/input" "$store/comfyui/user"
cat > /opt/noderune/models.yaml <<END_MODELS
noderune:
  base_path: $m
  is_default: true
  checkpoints: checkpoints
  diffusion_models: diffusion_models
  text_encoders: text_encoders
  vae: vae
  loras: loras
  controlnet: controlnet
  upscale_models: upscale_models
END_MODELS
cd /opt/comfyui
keep_running python main.py --listen 127.0.0.1 --port 8188 --extra-model-paths-config /opt/noderune/models.yaml \\
  --output-directory "$store/comfyui/output" --input-directory "$store/comfyui/input" --user-directory "$store/comfyui/user"
until curl -s -o /dev/null http://127.0.0.1:8188/; do sleep 1; done`,
  `
Ready. Open ComfyUI from your machine on noderune.com.
Pictures are in comfyui/output, models go in comfyui/models.`,
  8188,
);

export const JUPYTER = setup(
  `${STORE}
step "Starting Jupyter"
cd "$store"
keep_running jupyter lab --ip 127.0.0.1 --port 8888 --no-browser --allow-root \\
  --IdentityProvider.token= --ServerApp.allow_remote_access=True --ServerApp.root_dir="$store"
until curl -s -o /dev/null http://127.0.0.1:8888/lab; do sleep 1; done`,
  `
Ready. Open Jupyter from your machine on noderune.com.`,
  8888,
);

/** The job page: upload files, press start, take the result. Without SSH. */
const runner = (kind: string, install: string) =>
  setup(
    `${STORE}
curl -fsSL --retry 5 -o /opt/noderune/runner.py ${RUNNER_URL}
echo "${RUNNER_HASH}  /opt/noderune/runner.py" | sha256sum -c -
${install.trim()}
step "Starting"
keep_running python /opt/noderune/runner.py ${kind} "$store/jobs" 8730
until curl -s -o /dev/null http://127.0.0.1:8730/; do sleep 0.5; done`,
    `
Ready. Open the job page from your machine on noderune.com.`,
    8730,
  );

export const TRANSCRIBE = runner(
  "transcribe",
  `
step "Installing speech recognition"
pip install -q faster-whisper==1.2.1 av==18.1.1
step "Downloading the speech model, 3 GB"
python -c "from huggingface_hub import snapshot_download as d; d('Systran/faster-whisper-large-v3', revision='edaa852ec7e145841d8ffdb056a99866b5f0a478')"`,
);

export const FINE_TUNE = runner(
  "finetune",
  `
step "Installing the training tools"
pip install -q transformers==5.27.1 trl==1.20.0 peft==0.22.0 datasets==5.2.0 accelerate==1.16.0
step "Downloading the base model, 8 GB"
python -c "from huggingface_hub import snapshot_download as d; d('Qwen/Qwen3-4B', ignore_patterns=['*.gguf'])"`,
);

export const RUN_SCRIPT = runner("script", "");
