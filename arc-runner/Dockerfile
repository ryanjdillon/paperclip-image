# ARC runner: the stock GitHub Actions runner image with single-user Nix, for
# the self-hosted runner scale sets in nix-config (docs/k3s/arc.md). A job in
# a repo whose toolchain exists only in its flake runs `nix develop` here.
#
# The owner chose the stock image with Nix added, not an image built with Nix
# (2026-11-29). Each part is pinned (base by digest, Nix by store path and
# hash), so a later step can make an SBOM of the image and scan it.

# Nix, as one static binary (no store closure of its own), so it lives in the
# image while the store (/nix) is the runner's volume. Realised by store path
# from cache.nixos.org, whose signature and NAR hash the nixos/nix image
# verifies; the binary's own hash is pinned too.
#
# 2.35.6 is the newest release that is 2 weeks old or more (2026-11-10,
# releases.nixos.org; 2.36.0 is from 2026-11-19), and nixpkgs' default `nix`
# on nixos-unstable 25f09f0f. The Nix manual's stable install page names
# 2.34.9, but cache.nixos.org has no static build of 2.34.9.
#
# To bump (Renovate opens a PR for a new NIX_VERSION but cannot do this):
#   1. NIX_STATIC: `nix eval --raw nixpkgs#pkgsStatic.nix.outPath` on a
#      nixpkgs that has the new version; check that cache.nixos.org has it;
#   2. the nixos/nix tag and digest below, to the same version;
#   3. NIX_STATIC_SHA256: build once, take the hash from the failing check.
# NIX_VERSION is only a Renovate trigger (nothing reads it).
# renovate: datasource=github-releases depName=NixOS/nix
ARG NIX_VERSION=2.35.6
FROM nixos/nix:2.35.6@sha256:b49cb33f3a7e5cf3933ad8774529de0e3807ec5cf54987aa7ccdfb49f2fc55ed AS nix
ARG NIX_STATIC=/nix/store/dvn5afhsq0hrs9lag14jr9ah0hx4cc8q-nix-static-x86_64-unknown-linux-musl-2.35.6
ARG NIX_STATIC_SHA256=b712a7f5aca7b7c14f9f6ed743cd67dfee4f8da9e6976d76cc3bde233a10a8a3
# bin/nix is a symlink to the binary in a second store path; install
# copies the target.
RUN nix-store --realise "$NIX_STATIC" \
 && install -m 755 "$NIX_STATIC/bin/nix" /nix-static \
 && echo "$NIX_STATIC_SHA256  /nix-static" | sha256sum -c - \
 && /nix-static --version

# The stock runner image, the same one that the scale sets without Nix use.
# GitHub refuses jobs to a runner that is too old, so merge its updates.
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300

USER root

# Nix: the binary and its classic-command names, and an image-owned nix.conf.
COPY --from=nix /nix-static /usr/local/bin/nix
# No nix-collect-garbage: a job must not collect garbage (start.sh).
RUN for n in nix-build nix-env nix-hash nix-instantiate \
      nix-prefetch-url nix-shell nix-store; do \
      ln -s nix "/usr/local/bin/$n"; \
    done \
 && nix --version
COPY nix.conf /etc/nix/nix.conf
COPY --chmod=755 start.sh /usr/local/bin/arc-runner-start

# The mount point of the store volume. Owned by the runner user, so that a
# local `docker run` without the volume also works.
RUN mkdir -m 755 /nix && chown 1001:1001 /nix

# The runner user, 1001, as in the stock image. Its sudo cannot become root
# in the cluster (no_new_privs), and Nix does not need it.
USER 1001:1001

# Test the binary and nix.conf as the runner user, in a throwaway store.
# Nix only warns about an unknown setting, so any output on stderr fails.
RUN nix --store /tmp/nix-test store info \
 && test -z "$(nix config show 2>&1 >/dev/null)" \
 && nix config show experimental-features | grep -qw flakes \
 && test "$(nix config show store)" = local \
 && test "$(nix config show sandbox)" = false \
 && test "$(nix config show require-sigs)" = true \
 && rm -rf /tmp/nix-test

CMD ["/usr/local/bin/arc-runner-start"]
