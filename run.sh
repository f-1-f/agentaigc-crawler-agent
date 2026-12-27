#!/bin/bash
if [ -f /root/.zhihu-agent.env ]; then
  set -a
  . /root/.zhihu-agent.env
  set +a
fi

if [ -f /root/my-crawler-agent/.env ]; then
  set -a
  . /root/my-crawler-agent/.env
  set +a
fi

# 正式 Runner 中图片多模态请求连续超时；默认走文字证据，可用环境变量覆盖。
export BENCH_DISABLE_VISION="${BENCH_DISABLE_VISION:-1}"
# 单题 180s 限制下降低累计模型 Token 与超时概率，可用环境变量覆盖。
export AGENT_MAX_ROUNDS="${AGENT_MAX_ROUNDS:-8}"

DIAG=/tmp/agent-diag.log
{
  echo "time=$(date -Iseconds)"
  echo "env_keys=$(env | cut -d= -f1 | tr '\n' ',')"
  for n in NODE_EXTRA_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE CURL_CA_BUNDLE HTTPS_PROXY HTTP_PROXY ALL_PROXY NO_PROXY; do
    v=${!n}
    if [ -n "$v" ]; then
      safe=$(printf '%s' "$v" | sed -E 's#//[^:@]+:[^@]+@#//<redacted>@#')
      echo "$n=$safe"
    fi
  done
  for n in NODE_EXTRA_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE CURL_CA_BUNDLE; do
    v=${!n}
    if [ -n "$v" ]; then
      echo "$n exists=$([ -f "$v" ] && echo yes || echo no) size=$([ -f "$v" ] && wc -c <"$v" || echo 0)"
    fi
  done
} >"$DIAG" 2>&1 || true

exec node /root/my-crawler-agent/dist/index.js "$@" 2>>/tmp/agent-stderr.log
