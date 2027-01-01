# syntax=docker/dockerfile:1
# Lightleaf — multi-stage build producing a small runtime image with folio, git and Typst.
#
#   docker build -t lightleaf .                                   # folio, no TeX Live (~525 MB)
#   docker build --build-arg TEXLIVE=true -t lightleaf .          # + TeX Live for pdflatex (~1.5 GB)
#   docker build --build-arg TEXLIVE=true --build-arg TEX_PACKAGES="texlive-latex-recommended latexmk" -t lightleaf .
#
# folio is published for amd64 only, so other architectures always get TeX Live.

# ---- frontend ----------------------------------------------------------------------------
FROM node:22-bookworm-slim AS web
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# ---- backend -----------------------------------------------------------------------------
FROM rust:1-bookworm AS server
WORKDIR /src
# Build dependencies first so they are cached across source changes.
COPY Cargo.toml Cargo.lock ./
# The workspace also lists the (separately built) reviewer crate and xtask; stubs are enough here.
COPY reviewer/Cargo.toml reviewer/Cargo.toml
COPY xtask/Cargo.toml xtask/Cargo.toml
# The empty stubs use none of the dependencies; silence cargo's unused-dependency lint for this build only.
RUN mkdir -p src frontend/dist reviewer/src xtask/src && echo 'fn main() {}' > src/main.rs \
 && echo 'fn main() {}' > reviewer/src/main.rs && echo 'fn main() {}' > xtask/src/main.rs \
 && cp Cargo.toml /tmp/Cargo.toml \
 && printf '\n[workspace.lints.cargo]\nunused_dependencies = "allow"\n' >> Cargo.toml \
 && cargo build --release && mv /tmp/Cargo.toml Cargo.toml \
 && rm -rf src target/release/deps/lightleaf* target/release/lightleaf*
COPY src ./src
COPY --from=web /web/dist ./frontend/dist
# The git commit, shown in the user menu: --build-arg LIGHTLEAF_REVISION=$(git rev-parse HEAD)
ARG LIGHTLEAF_REVISION
# COPY keeps host mtimes, older than the stub build above; without the touch cargo keeps the stub binary.
RUN touch src/main.rs && if [ -z "$LIGHTLEAF_REVISION" ]; then unset LIGHTLEAF_REVISION; fi \
 && cargo build --release && cp target/release/lightleaf /lightleaf

# ---- runtime -----------------------------------------------------------------------------
FROM debian:bookworm-slim
ARG TARGETARCH
ARG TYPST_VERSION=0.13.1
# TODO(flecart): the TEXLIVE=true build has not been tested since folio became the default.
ARG TEXLIVE=false
ARG TEX_PACKAGES="texlive-latex-recommended texlive-latex-extra texlive-fonts-recommended texlive-science texlive-xetex texlive-luatex texlive-bibtex-extra texlive-lang-european biber latexmk"
# folio comes from its apt repository's pool, pinned by hash. Only amd64 builds are published.
ARG FOLIO_VERSION=0.1.0~alpha2
ARG FOLIO_SHA256=d9c4a3986827a9b62c2f3e1aceb1ffe668458e863d5920b3dd20f8175521b9f9
ARG FOLIO_FONTS_SHA256=cc3cb06cc1ce1a7c014ccc11e10c03a1d54d1f04d576a56b51000d7374da88b3
RUN tex=""; if [ "$TEXLIVE" = true ] || [ "${TARGETARCH:-amd64}" != amd64 ]; then tex="$TEX_PACKAGES"; fi \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates git tini curl xz-utils perl fontconfig $tex \
 && if [ "${TARGETARCH:-amd64}" = "amd64" ]; then \
      pool=https://flecart.github.io/folio-apt/pool/alpha/f \
      && curl -fsSLo /tmp/folio.deb "$pool/folio/folio_${FOLIO_VERSION}_amd64.deb" \
      && curl -fsSLo /tmp/folio-fonts-extra.deb "$pool/folio-fonts-extra/folio-fonts-extra_${FOLIO_VERSION}_all.deb" \
      && printf '%s  /tmp/folio.deb\n%s  /tmp/folio-fonts-extra.deb\n' "$FOLIO_SHA256" "$FOLIO_FONTS_SHA256" | sha256sum -c - \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends /tmp/folio.deb /tmp/folio-fonts-extra.deb \
      && rm /tmp/folio.deb /tmp/folio-fonts-extra.deb; \
    fi \
 && arch=$([ "$TARGETARCH" = "arm64" ] && echo aarch64 || echo x86_64) \
 && curl -fsSL "https://github.com/typst/typst/releases/download/v${TYPST_VERSION}/typst-${arch}-unknown-linux-musl.tar.xz" \
      | tar -xJ --strip-components=1 -C /usr/local/bin "typst-${arch}-unknown-linux-musl/typst" \
 && apt-get purge -y curl xz-utils && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* \
 && useradd --system --uid 10001 --create-home --home-dir /home/lightleaf lightleaf \
 && mkdir -p /data && chown lightleaf:lightleaf /data
COPY --from=server /lightleaf /usr/local/bin/lightleaf
USER lightleaf
# Warm the LuaTeX font cache so the first LuaLaTeX/fontspec compile is fast.
RUN (command -v luaotfload-tool >/dev/null && luaotfload-tool --update >/dev/null 2>&1) || true
# The compose file runs the container as the host owner of ./data, so any UID must be able to use $HOME.
USER root
RUN chmod 1777 /home/lightleaf
USER lightleaf
ENV LIGHTLEAF_DATA=/data \
    LIGHTLEAF_BIND=0.0.0.0:8080 \
    RUST_LOG=lightleaf=info
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8080 && printf 'GET /api/health HTTP/1.0\\r\\n\\r\\n' >&3 && grep -q ok <&3"]
# tini reaps orphaned compiler processes (latexmk/biber children) and forwards signals.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["lightleaf"]
