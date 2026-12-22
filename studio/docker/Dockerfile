FROM node:22.23.4-bookworm-slim
ARG CODEX_VERSION=0.178.0
# Empty versions omit optional CLIs and leave their capabilities unadvertised.
ARG CLAUDE_CODE_VERSION=""
ARG OPENCODE_VERSION=""

# Resolve the architecture-specific NSS library for the host UID. CLI native binaries
# ship as optional npm dependencies, including on arm64.
RUN apt-get update && apt-get install -y --no-install-recommends \
      bash build-essential ca-certificates file git jq libnss-wrapper patch pkg-config \
      procps python3 python3-venv ripgrep unzip zip \
    && ln -s "$(dpkg -L libnss-wrapper | grep '/libnss_wrapper.so$')" /usr/local/lib/libnss_wrapper.so \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --include=optional --no-fund --no-audit "@openai/codex@${CODEX_VERSION}" \
    && if [ -n "$CLAUDE_CODE_VERSION" ]; then \
         npm install --global --include=optional --no-fund --no-audit "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
       fi \
    && if [ -n "$OPENCODE_VERSION" ]; then \
         npm install --global --include=optional --no-fund --no-audit "opencode-ai@${OPENCODE_VERSION}"; \
       fi \
    && npm cache clean --force

COPY bridge.mjs /opt/daytwobench/bridge.mjs
# The host checks bridge compatibility and executable versions before mounting a workspace.
LABEL io.daytwobench.bridge="1" \
      io.daytwobench.harnesses="codex=${CODEX_VERSION},claude=${CLAUDE_CODE_VERSION},opencode=${OPENCODE_VERSION}"
USER node
# Exec directly so the bridge owns the attached streams and receives container signals.
ENTRYPOINT ["/usr/local/bin/node", "/opt/daytwobench/bridge.mjs"]
