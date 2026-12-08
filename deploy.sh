#!/usr/bin/env bash
# Copies the app to a server over SSH and builds the Docker image there.
#   ./deploy.sh <ssh-host> [--with-env]
# --with-env also copies your local .env (contains the AI key) the first time.
# The app goes to ~/z80/workspace/instranscription on the server and the `instranscription`
# command is linked into ~/.local/bin.
set -euo pipefail

HOST="${1:?Uso: ./deploy.sh <host-ssh> [--with-env]}"
WITH_ENV="${2:-}"
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEST='z80/workspace/instranscription'  # /config/workspace in the z80-dev (CloudCLI) container; ~/projects/instranscription links here

echo "==> Copiando código a $HOST:~/$DEST"
ssh "$HOST" "mkdir -p ~/$DEST"
rsync -az --delete \
  --exclude node_modules --exclude dist --exclude '.env' --exclude '*.json.bak' \
  "$SRC/" "$HOST:$DEST/"

if [[ "$WITH_ENV" == "--with-env" ]]; then
  echo "==> Copiando .env (solo si no existe ya en el servidor)"
  ssh "$HOST" "test -f ~/$DEST/.env" && echo "    Ya existe; no se sobrescribe." || {
    scp -q "$SRC/.env" "$HOST:$DEST/.env"
    ssh "$HOST" "chmod 600 ~/$DEST/.env"
  }
fi

echo "==> Construyendo la imagen Docker en el servidor"
ssh "$HOST" "cd ~/$DEST && docker build -q -t instranscription . && mkdir -p ~/.local/bin && ln -sf ~/$DEST/bin/instranscription ~/.local/bin/instranscription"

echo "==> Listo. En el servidor:"
echo "    instranscription 'https://www.instagram.com/reel/…' -o reel.json"
ssh "$HOST" 'command -v instranscription >/dev/null || echo "    (Abre una sesión nueva o añade ~/.local/bin al PATH)"'
