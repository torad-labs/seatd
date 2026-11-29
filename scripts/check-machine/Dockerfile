# The machine seatd's whole check runs in, on whichever machine the pre-push runner chooses
# (scripts/remote-check.sh): Debian booted with its own systemd, so the
# check's user has a real user manager and the tests' `systemd-run --user --scope` makes real scopes, as on the host
# the seats run on. Everything the check runs comes from here or from the tree; nothing of the machine it runs on.
FROM debian:trixie

ENV DEBIAN_FRONTEND=noninteractive
# systemd and a user bus for the user manager; util-linux for choom and setsid, bsdutils for script, which the tests
# drive programs through; chromium for the browser journeys; a C toolchain for the screen engine's crate.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    systemd systemd-sysv dbus dbus-user-session libpam-systemd \
    ca-certificates curl unzip xz-utils git bash util-linux bsdutils procps psmisc python3 tmux \
    chromium fonts-dejavu-core build-essential pkg-config \
  && rm -rf /var/lib/apt/lists/*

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
