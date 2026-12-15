# Cross-compiles the inkledger desktop app for Windows x64 (NSIS installer) on Linux: see scripts/dist-windows.sh.
# Tauri's documented route from non-Windows hosts: MSVC target + cargo-xwin (Microsoft CRT and SDK) + LLVM tools
# (lld-link, llvm-rc for the icon/version resources) + NSIS. Runs natively on arm64 (colima) and x86_64.
# Rust as on the host (rust-toolchain: none, so the image pins it); tauri-cli as package.json's @tauri-apps/cli.
FROM rust:1.93-trixie

RUN apt-get update \
 && apt-get install -y --no-install-recommends clang lld llvm nsis p7zip-full pkg-config libayatana-appindicator3-dev \
 && rm -rf /var/lib/apt/lists/*

# unversioned llvm-rc, llvm-lib, lld-link, clang-cl
RUN ln -s "$(ls -d /usr/lib/llvm-*/bin | sort -V | tail -1)" /opt/llvm-bin
ENV PATH="/opt/llvm-bin:${PATH}"

RUN rustup target add x86_64-pc-windows-msvc \
 && rustup component add clippy \
 && cargo install --locked cargo-xwin@0.23.1 tauri-cli@2.13.0 \
 && rm -rf /usr/local/cargo/registry

# caches and build output live in named volumes (see dist-windows.sh), not in the bind-mounted checkout
ENV XWIN_CACHE_DIR=/xwin CARGO_TARGET_DIR=/target
WORKDIR /src-tauri
