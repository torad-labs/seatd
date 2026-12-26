# The machine seatd's whole check runs in, on whichever machine scripts/remote-check.sh is started
# (scripts/remote-check.sh): Debian booted with its own systemd, so the
# check's user has a real user manager and the tests' `systemd-run --user --scope` makes real scopes, as on the host
# the seats run on. Everything the check runs comes from here or from the tree; nothing of the machine it runs on.
FROM debian:trixie

ENV DEBIAN_FRONTEND=noninteractive
# systemd and a user bus for the user manager; util-linux for choom and setsid, bsdutils for script, which the tests
# drive programs through; chromium for the browser journeys; a C toolchain for the screen engine's crate; file, which
# scripts/rig-build.sh reads each built binary's kind with.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    systemd systemd-sysv dbus dbus-user-session libpam-systemd \
    ca-certificates curl unzip xz-utils git bash util-linux bsdutils procps psmisc python3 tmux file \
    chromium fonts-dejavu-core build-essential pkg-config \
  && rm -rf /var/lib/apt/lists/*

# The real gitleaks the public export's tests run (scripts/export-oss/_export-oss-rig.ts), at the version CI pins in
# .github/workflows/ci.yml, each archive checked against its release's sha256.
ARG GITLEAKS_VERSION=8.30.1
RUN case "$(dpkg --print-architecture)" in \
      amd64) asset=linux_x64 sum=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;; \
      arm64) asset=linux_arm64 sum=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;; \
      *) echo "no gitleaks build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac \
  && curl -fsSL -o /tmp/gitleaks.tar.gz \
    "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_${asset}.tar.gz" \
  && printf '%s  %s\n' "$sum" /tmp/gitleaks.tar.gz | sha256sum -c - \
  && tar -xzf /tmp/gitleaks.tar.gz -C /usr/local/bin gitleaks \
  && rm /tmp/gitleaks.tar.gz

# The check's user, whose user manager starts at boot (linger), as a seat host's user's does.
RUN useradd --create-home --uid 1000 --shell /bin/bash check \
  && mkdir -p /var/lib/systemd/linger \
  && touch /var/lib/systemd/linger/check

# The bun .tool-versions pins, which scripts/remote-check.sh passes in, and the Rust release rust-toolchain.toml pins,
# so the image is the check's own.
ARG BUN_VERSION
ARG RUST_VERSION=1.94.1
USER check
RUN curl -fsSL https://bun.sh/install | bash -s "bun-v${BUN_VERSION}" \
  && curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain "${RUST_VERSION}"
USER root

# Only what the check needs boots: no getty, no timers.
RUN systemctl mask getty.target systemd-timesyncd.service apt-daily.timer apt-daily-upgrade.timer \
    e2scrub_all.timer fstrim.timer 2> /dev/null || true

STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
