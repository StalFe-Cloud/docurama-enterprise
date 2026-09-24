#!/usr/bin/env bash
# Deploy a commit to a server over SSH, without GitHub: the commit is pushed
# straight into the server's repository, then scripts/deploy-vps.sh from that
# same commit rolls it out there (live database protected, health-gated). The
# server needs no GitHub access or credentials.
#
#   bash scripts/deploy-over-ssh.sh <ssh-host> <workdir> <compose-project> <health-port> [git-ref]
#   bash scripts/deploy-over-ssh.sh nexa-vps /opt/docurama-cloud docurama-cloud 3002
#
# The rollout runs detached on the server, so a dropped connection cannot stop
# it half-way; this script follows its log until it passes or fails.
set -euo pipefail
HOST="${1:?usage: deploy-over-ssh.sh <ssh-host> <workdir> <compose-project> <health-port> [git-ref]}"
WORKDIR="${2:?workdir}"; PROJECT="${3:?compose project}"; PORT="${4:?health port}"; REF="${5:-HEAD}"
SHA="$(git rev-parse --verify "$REF^{commit}")"
SHORT="$(git rev-parse --short "$SHA")"
BRANCH="deploy/$SHORT"
LOG="deploy-$PROJECT-$(date +%Y%m%d-%H%M%S).log"
SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$HOST")

echo "== pushing $SHORT to $HOST:$WORKDIR as $BRANCH"
git push "$HOST:$WORKDIR" "$SHA:refs/heads/$BRANCH"

echo "== rolling out (log on the server: ~/$LOG)"
"${SSH[@]}" "git -C '$WORKDIR' show '$BRANCH:scripts/deploy-vps.sh' > /tmp/deploy-vps-$SHORT.sh && \
  setsid nohup sh /tmp/deploy-vps-$SHORT.sh '$WORKDIR' '$PROJECT' '$PORT' '$BRANCH' > \"\$HOME/$LOG\" 2>&1 < /dev/null &"

seen=0
while :; do
  sleep 5
  out="$("${SSH[@]}" "cat \"\$HOME/$LOG\"" 2>/dev/null)" || continue
  lines=$(printf '%s\n' "$out" | wc -l)
  if [ "$lines" -gt "$seen" ]; then printf '%s\n' "$out" | tail -n +$((seen + 1)); seen=$lines; fi
  if printf '%s\n' "$out" | grep -q '\[deploy\] OK at'; then
    "${SSH[@]}" "rm -f /tmp/deploy-vps-$SHORT.sh"
    exit 0
  fi
  if printf '%s\n' "$out" | grep -qE '\[deploy\] FAILED|FATAL|fatal:'; then exit 1; fi
done
