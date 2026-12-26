# SPDX-License-Identifier: GPL-3.0-only
#
# cluster-plusd build, host test, clippy, and Ubuntu 18.04 (glibc 2.27) target
# build + ABI verification gates.

CARGO            ?= cargo
PYTHON           ?= python3
BUILD            ?= build
CARGO_TARGET_DIR ?= target
BINARY           := cluster-plusd
TARGET     := x86_64-unknown-linux-gnu
IMAGE      := cluster-plusd-build:$(shell cksum < docker/Dockerfile | cut -d' ' -f1)
ABI_SCRIPT ?= ../../chyiz-idrive-apps/native/cluster-render/dcsm/tools/abi.py
ABI_SYMS   ?= ../../chyiz-idrive-apps/native/cluster-render/dcsm/abi/libvsomeip3.so.3.symbols

.PHONY: all host test clippy target target-in-docker abi-check clean

all: test clippy

host:
	mkdir -p $(BUILD)/host
	$(CARGO) build --release
	cp target/release/$(BINARY) $(BUILD)/host/$(BINARY)

test:
	$(CARGO) test

clippy:
	$(CARGO) clippy --all-targets -- -D warnings

docker-image:
	docker image inspect $(IMAGE) >/dev/null 2>&1 || \
		docker build --progress=plain --platform linux/amd64 -t $(IMAGE) docker

target: docker-image
	docker run --rm --platform linux/amd64 --user "$$(id -u):$$(id -g)" \
		-v "$(CURDIR):/w" -w /w \
		-e CARGO_HOME=/w/$(BUILD)/cargo-home \
		-e CARGO_TARGET_DIR=/w/$(BUILD)/cargo-target \
		$(IMAGE) make target-in-docker

target-in-docker:
	@grep -rnE '(->|\.)(wait_for|wait_until)[[:space:]]*\(' cpp; [ $$? -eq 1 ] || { \
		echo "FAIL: std::condition_variable timed waits hang on iDrive 7 (CLOCK_MONOTONIC libstdc++)" >&2; exit 1; }
	RUSTFLAGS="-C link-arg=-Wl,--dynamic-linker=/lib/ld-linux-x86-64.so.2 -C link-arg=-Wl,--as-needed" \
		$(CARGO) build --release --locked --target $(TARGET)
	mkdir -p $(BUILD)/target
	cp $(CARGO_TARGET_DIR)/$(TARGET)/release/$(BINARY) $(BUILD)/target/$(BINARY)
	$(MAKE) abi-check BINARY_PATH=$(BUILD)/target/$(BINARY)

# Mandatory MGU ABI gate (runs inside Ubuntu 18.04 container with binutils):
#   1. ELF64 x86-64 with interpreter /lib/ld-linux-x86-64.so.2 (unit has no /lib64).
#   2. Zero DT_NEEDED on libvsomeip3 (dlopen only).
#   3. Symbol versions <= GLIBC_2.27, GLIBCXX_3.4.24, CXXABI_1.3.11.
#   4. No pthread_cond_timedwait without pthread_condattr_setclock.
BINARY_PATH ?= $(BUILD)/target/$(BINARY)
abi-check:
	@test -f "$(BINARY_PATH)" || { echo "FAIL: missing binary $(BINARY_PATH)" >&2; exit 1; }
	@! readelf -dW "$(BINARY_PATH)" | grep -iE 'NEEDED.*vsomeip' || { \
		echo "FAIL: $(BINARY_PATH) has DT_NEEDED on libvsomeip3 (must use dlopen)" >&2; exit 1; }
	@if [ -f "$(ABI_SCRIPT)" ] && [ -f "$(ABI_SYMS)" ]; then \
		$(PYTHON) "$(ABI_SCRIPT)" check "$(BINARY_PATH)" "$(ABI_SYMS)"; \
	else \
		printf '%s\n' \
			'import re, subprocess, sys' \
			'b = sys.argv[1]' \
			'hdr = subprocess.check_output(["readelf", "-hlW", b], universal_newlines=True)' \
			'problems = []' \
			'if not ("X86-64" in hdr and "ELF64" in hdr):' \
			'    problems.append("not ELF64 x86-64")' \
			'interp = re.findall(r"Requesting program interpreter: ([^\]]+)\]", hdr)' \
			'if interp != ["/lib/ld-linux-x86-64.so.2"]:' \
			'    problems.append("bad interpreter: %r" % (interp,))' \
			'maxv = {"GLIBC": (2, 27), "GLIBCXX": (3, 4, 24), "CXXABI": (1, 3, 11)}' \
			'undef = set()' \
			'for line in subprocess.check_output(["readelf", "--dyn-syms", "-W", b], universal_newlines=True).splitlines():' \
			'    p = line.split()' \
			'    if len(p) < 8 or not p[0].endswith(":") or p[0] == "Num:":' \
			'        continue' \
			'    name, ver = (p[7].split("@", 1) + [""])[:2]' \
			'    ver = ver.lstrip("@")' \
			'    if p[6] == "UND":' \
			'        undef.add(name)' \
			'    m = re.match(r"(GLIBC|GLIBCXX|CXXABI)_([0-9.]+)$$", ver)' \
			'    if m and tuple(int(x) for x in m.group(2).split(".")) > maxv[m.group(1)]:' \
			'        problems.append("%s needs %s" % (name, ver))' \
			'if "pthread_cond_timedwait" in undef and "pthread_condattr_setclock" not in undef:' \
			'    problems.append("pthread_cond_timedwait without pthread_condattr_setclock")' \
			'print("\n".join(problems) if problems else "%s: abi ok" % b)' \
			'sys.exit(1 if problems else 0)' \
			| $(PYTHON) - "$(BINARY_PATH)"; \
	fi

clean:
	rm -rf $(BUILD) target
