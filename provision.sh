#!/usr/bin/env bash
# Provisiona uma nova instalação (um canal de TV por VPS).
#
#   ./provision.sh install --streaming streaming.canal.com.br --rtmp rtmp.canal.com.br \
#                          --email ti@canal.com.br --channel "Canal Exemplo" \
#                          --admin-user maria --admin-name "Maria Souza"
#
#   ./provision.sh create-admin --url http://localhost:8095 --super-user videomart \
#                          --super-pass '...' --admin-user maria --admin-name "Maria Souza"
#
# `install` gera o .env (com senhas aleatórias), sobe a stack e cria o
# administrador do canal. As senhas são mostradas UMA vez no final.
set -euo pipefail

cd "$(dirname "$0")"

die() { echo "Erro: $*" >&2; exit 1; }

usage() {
  sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
  cat <<'EOF'

Opções do install:
  --streaming DOMINIO     domínio do painel/monitor (obrigatório)
  --rtmp DOMINIO          domínio do player RTMP (obrigatório)
  --email EMAIL           e-mail para o Let's Encrypt (obrigatório)
  --channel NOME          nome do canal exibido nas telas (obrigatório)
  --super-user USUARIO    usuário de suporte oculto (padrão: videomart)
  --admin-user USUARIO    cria o administrador do canal (senha aleatória)
  --admin-name NOME       nome do administrador (padrão: Administrador)
  --srt-base N --srt-max N  faixa de portas SRT (padrão: 8900-8930)
  --proxy-network NOME    rede Docker do nginx-proxy (padrão: tvplay-web_default)
  --output ARQUIVO        onde gravar o .env (padrão: ./.env)
  --no-start              só gera o .env, não sobe a stack
  --force                 sobrescreve um .env existente
EOF
}

rand_pass() { openssl rand -base64 36 | tr -dc 'A-Za-z0-9' | cut -c1-20; }

# Escapa \ e " para montar JSON simples sem depender do jq.
json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

create_admin() {
  local url="$1" suser="$2" spass="$3" auser="$4" aname="$5" apass="$6"
  local jar; jar="$(mktemp)"
  local code
  code=$(curl -s -o /dev/null -w '%{http_code}' -c "$jar" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$(json_escape "$suser")\",\"password\":\"$(json_escape "$spass")\"}" "$url/admin/api/login")
  [ "$code" = "200" ] || { rm -f "$jar"; die "login do suporte falhou (HTTP $code)"; }
  code=$(curl -s -o /dev/null -w '%{http_code}' -b "$jar" -H 'Content-Type: application/json' \
    -d "{\"username\":\"$(json_escape "$auser")\",\"name\":\"$(json_escape "$aname")\",\"password\":\"$(json_escape "$apass")\",\"role\":\"admin\"}" \
    "$url/admin/api/users")
  rm -f "$jar"
  case "$code" in
    201) return 0 ;;
    409) die "o usuário \"$auser\" já existe" ;;
    *)   die "não foi possível criar o administrador (HTTP $code)" ;;
  esac
}

valid_user() { [[ "$1" =~ ^[a-z0-9][a-z0-9._-]{2,31}$ ]]; }
valid_domain() { [[ "$1" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$ ]]; }

cmd="${1:-}"; [ -n "$cmd" ] && shift || true

case "$cmd" in
  create-admin)
    URL="http://localhost:8095"; SUSER=""; SPASS=""; AUSER=""; ANAME="Administrador"
    while [ $# -gt 0 ]; do
      case "$1" in
        --url) URL="$2"; shift 2 ;;
        --super-user) SUSER="$2"; shift 2 ;;
        --super-pass) SPASS="$2"; shift 2 ;;
        --admin-user) AUSER="$2"; shift 2 ;;
        --admin-name) ANAME="$2"; shift 2 ;;
        *) die "opção desconhecida: $1" ;;
      esac
    done
    [ -n "$SUSER" ] && [ -n "$SPASS" ] && [ -n "$AUSER" ] || die "informe --super-user, --super-pass e --admin-user"
    valid_user "$AUSER" || die "usuário inválido (3-32 caracteres: letras minúsculas, números, ponto, hífen, sublinhado)"
    APASS="$(rand_pass)"
    create_admin "$URL" "$SUSER" "$SPASS" "$AUSER" "$ANAME" "$APASS"
    echo "Administrador criado: $AUSER / $APASS   (anote agora; a senha não é gravada)"
    ;;

  install)
    STREAMING=""; RTMP=""; EMAIL=""; CHANNEL=""; SUSER="videomart"; AUSER=""; ANAME="Administrador"
    SRT_BASE=8900; SRT_MAX=8930; PROXY="tvplay-web_default"; OUTPUT=".env"; START=1; FORCE=0
    while [ $# -gt 0 ]; do
      case "$1" in
        --streaming) STREAMING="$2"; shift 2 ;;
        --rtmp) RTMP="$2"; shift 2 ;;
        --email) EMAIL="$2"; shift 2 ;;
        --channel) CHANNEL="$2"; shift 2 ;;
        --super-user) SUSER="$2"; shift 2 ;;
        --admin-user) AUSER="$2"; shift 2 ;;
        --admin-name) ANAME="$2"; shift 2 ;;
        --srt-base) SRT_BASE="$2"; shift 2 ;;
        --srt-max) SRT_MAX="$2"; shift 2 ;;
        --proxy-network) PROXY="$2"; shift 2 ;;
        --output) OUTPUT="$2"; shift 2 ;;
        --no-start) START=0; shift ;;
        --force) FORCE=1; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "opção desconhecida: $1" ;;
      esac
    done

    [ -n "$STREAMING" ] && [ -n "$RTMP" ] && [ -n "$EMAIL" ] && [ -n "$CHANNEL" ] \
      || { usage; die "faltam opções obrigatórias (--streaming, --rtmp, --email, --channel)"; }
    valid_domain "$STREAMING" || die "domínio inválido: $STREAMING"
    valid_domain "$RTMP" || die "domínio inválido: $RTMP"
    [[ "$EMAIL" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || die "e-mail inválido: $EMAIL"
    valid_user "$SUSER" || die "--super-user inválido"
    [ -z "$AUSER" ] || valid_user "$AUSER" || die "--admin-user inválido (3-32 caracteres: letras minúsculas, números, ponto, hífen, sublinhado)"
    [[ "$SRT_BASE" =~ ^[0-9]+$ && "$SRT_MAX" =~ ^[0-9]+$ ]] || die "faixa de portas SRT inválida"
    [ "$SRT_BASE" -ge 1024 ] && [ "$SRT_MAX" -le 65535 ] && [ "$SRT_BASE" -le "$SRT_MAX" ] || die "faixa de portas SRT inválida"
    case "$CHANNEL$PROXY" in *$'\n'*|*\"*|*\$*|*\`*|*\\*) die "--channel/--proxy-network não aceitam aspas, \$, crase, barra invertida ou quebra de linha" ;; esac

    if [ -e "$OUTPUT" ] && [ "$FORCE" -ne 1 ]; then
      die "$OUTPUT já existe (use --force para sobrescrever; as senhas atuais serão perdidas)"
    fi
    if [ "$START" -eq 1 ] && [ -e scte-monitor/logs/users.json ] && [ "$FORCE" -ne 1 ]; then
      die "já existe uma instalação neste diretório (scte-monitor/logs/users.json). Para uma instalação nova use um clone limpo; --force ignora esta checagem"
    fi
    command -v openssl >/dev/null || die "openssl não encontrado"
    if [ "$START" -eq 1 ]; then
      command -v docker >/dev/null || die "docker não encontrado"
      command -v curl >/dev/null || die "curl não encontrado"
      docker network inspect "$PROXY" >/dev/null 2>&1 \
        || die "rede Docker \"$PROXY\" não existe: o nginx-proxy + acme-companion precisa estar rodando nesta VPS (ou use --proxy-network)"
    fi

    SPASS="$(rand_pass)"
    MTX_PASS="$(openssl rand -hex 16)"

    umask 077
    cat > "$OUTPUT" <<ENV
# Gerado por provision.sh em $(date -u +%Y-%m-%dT%H:%M:%SZ). NÃO versionar.
SCTE_ADMIN_USER=$SUSER
SCTE_ADMIN_PASS=$SPASS
MEDIAMTX_API_PASS=$MTX_PASS
PROXY_NETWORK=$PROXY
DOMAIN_STREAMING=$STREAMING
DOMAIN_RTMP=$RTMP
LETSENCRYPT_EMAIL=$EMAIL
CHANNEL_NAME=$CHANNEL
SRT_PORT_BASE=$SRT_BASE
SRT_PORT_MAX=$SRT_MAX
ENV
    chmod 600 "$OUTPUT"
    echo "Arquivo $OUTPUT gerado."

    APASS=""
    if [ "$START" -eq 1 ]; then
      [ "$OUTPUT" = ".env" ] || die "para subir a stack o arquivo precisa se chamar .env (ou use --no-start)"
      echo "Subindo a stack (docker compose up -d --build)..."
      docker compose up -d --build
      echo -n "Aguardando o painel"
      for _ in $(seq 1 60); do
        curl -fs -o /dev/null http://localhost:8095/branding && break
        echo -n "."; sleep 2
      done
      echo
      curl -fs -o /dev/null http://localhost:8095/branding || die "o painel não respondeu em 2 minutos (veja: docker compose logs scte-monitor)"
      if [ -n "$AUSER" ]; then
        APASS="$(rand_pass)"
        create_admin "http://localhost:8095" "$SUSER" "$SPASS" "$AUSER" "$ANAME" "$APASS"
      fi
    fi

    cat <<SUMMARY

================ INSTALAÇÃO: $CHANNEL ================
Painel:      https://$STREAMING/admin
Player RTMP: https://$RTMP/
Entrada SRT: srt://$STREAMING:<porta da entrada>?...   (portas UDP $SRT_BASE-$SRT_MAX)

Suporte Videomart (oculto para o canal) -- GUARDE EM LOCAL SEGURO:
  usuário: $SUSER
  senha:   $SPASS    (também em $OUTPUT)
SUMMARY
    if [ -n "$APASS" ]; then
      cat <<SUMMARY

Administrador do canal (entregar ao cliente):
  usuário: $AUSER
  senha:   $APASS    (não é gravada; o admin pode trocá-la no painel)
SUMMARY
    elif [ "$START" -eq 1 ]; then
      echo
      echo "Nenhum administrador criado: entre como suporte e crie em \"Usuários do painel\"."
    fi
    cat <<SUMMARY

Falta fazer:
  1. DNS: registros A de $STREAMING e $RTMP apontando para esta VPS.
  2. Firewall: liberar 1935/tcp (RTMP), 80/443 (HTTPS) e UDP $SRT_BASE-$SRT_MAX (SRT).
==========================================================
SUMMARY
    ;;

  ""|-h|--help|help) usage ;;
  *) usage; die "comando desconhecido: $cmd" ;;
esac
