FROM almalinux:8@sha256:768bedc30fe0a536adb0a65d2eddb7caad364e514fbddd0ae9e026975f590342 AS build
ARG TARGETARCH
RUN dnf install -y clang git-core curl glibc-devel tar gzip && dnf clean all
WORKDIR /src
COPY blood/workspace.blood .github/workflows/blood.sha256 /pin/
RUN version=$(sed -n 's/.*toolchain: "\(.*\)".*/\1/p' /pin/workspace.blood) \
    && case "$TARGETARCH" in \
         amd64) archive="blood-$version-linux-x86_64.tar.gz" ;; \
         arm64) archive="blood-$version-linux-arm64.tar.gz" ;; \
         *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
       esac \
    && curl -fsSL --retry 3 -o "/tmp/$archive" "https://github.com/anomalyco/blood/releases/download/v$version/$archive" \
    && grep "  $archive\$" /pin/blood.sha256 | (cd /tmp && sha256sum -c -) \
    && mkdir /opt/blood \
    && tar -xzf "/tmp/$archive" -C /opt/blood
COPY blood ./
RUN /opt/blood/blood build w.main --release -o /out/w

FROM gcr.io/distroless/base-debian12:nonroot@sha256:7f0c72cd138b442ae0deeb69c08b1acf5525439ba251a49ad93c320a061567e5 AS runtime
WORKDIR /app

COPY --from=build --chown=65532:65532 /out/w /app/w

USER 65532:65532

EXPOSE 8080

ENTRYPOINT ["/app/w"]
CMD ["serve", "--port", "8080"]
