# Beta gatekeeper image. Build context: deploy/beta-gate. Standard library only, no module downloads.
# Same pinned Go image as meet-signal/Dockerfile; it is multi-arch (amd64 and the arm64 beta VM).
FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
WORKDIR /src
COPY go.mod *.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/beta-gate . && mkdir -p /out/data

FROM scratch
# CA roots for the HTTPS calls to api.telegram.org; nothing else is in the image.
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/beta-gate /beta-gate
# Owned by the runtime user so a fresh named volume mounted at /data is writable.
COPY --from=build --chown=10001:10001 /out/data /data
USER 10001:10001
EXPOSE 8081
ENTRYPOINT ["/beta-gate"]
