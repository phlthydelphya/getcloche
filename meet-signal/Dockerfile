FROM rust:1.98.1 AS wasm
WORKDIR /src
RUN rustup target add wasm32-unknown-unknown
COPY scripts/wasm-bindgen.sh /usr/local/bin/build-bindings
COPY mls-wasm/ ./mls-wasm/
RUN cd mls-wasm && cargo build --locked --release --target wasm32-unknown-unknown \
    && sh /usr/local/bin/build-bindings /src/mls-wasm/target/wasm32-unknown-unknown/release/latch_mls.wasm /out web

FROM node:22-alpine AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY client/ ./client/
COPY design/ ./design/
COPY --from=wasm /out/ ./client/pkg/
RUN npm run build

FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS build
# Empty for every shipped image. Only docker-compose.sharetest.yml passes
# latch_sharetest, for the SCREEN-01 19a test image.
ARG GO_TAGS=
# FIPS-01. 1 (the default, and every shipped image) links the Go Cryptographic
# Module v1.0.0 (CMVP #5247) and bakes in a startup check: the binary refuses
# to start with fips140 off or on any other module. 0 is for dev images only.
# The base image is pinned by digest and the tag is not re-resolved: a new patch
# is a kit change (FIPS-01 D2(a)).
ARG LATCH_FIPS=1
WORKDIR /src
COPY meet-signal/ ./meet-signal/
RUN cd meet-signal && go mod download \
    && case "$LATCH_FIPS" in \
        1) export GOFIPS140=v1.0.0; FIPS_LDFLAGS="-X main.fipsBuild=1";; \
        0) ;; \
        *) echo "LATCH_FIPS must be 0 or 1" >&2; exit 1;; \
    esac \
    && CGO_ENABLED=0 go build -tags "$GO_TAGS" -trimpath -ldflags="-s -w $FIPS_LDFLAGS" -o /out/meet-signal ./cmd/meet-signal

# Test-only stage for the FIPS-01 gate (scripts/fips-gate.cjs). Nothing ships
# from here: the shipped image is the last stage, the default target, and
# BuildKit builds only the stages a target needs. The pinned
# image plus a C compiler, which the race detector needs; the shipped build
# stage above keeps CGO_ENABLED=0 and has no compiler. The source is bind-mounted
# at run time because .dockerignore excludes *_test.go.
FROM golang:1.26.11-alpine@sha256:ecb67f987aa1a57794c91d19ade7ae0209f2f0f5496aaef9e6ae85ddf92d02ab AS fips-test
RUN apk add --no-cache build-base
WORKDIR /src/meet-signal

FROM alpine:3.21
RUN adduser -D -u 10001 latch
COPY --from=build /out/meet-signal /usr/local/bin/meet-signal
COPY --from=web /src/client/dist/ /app/client/
USER latch
ENV ADDR=:8080 \
    JVB_URL=http://jvb:8080 \
    STATIC_DIR=/app/client
EXPOSE 8080
ENTRYPOINT ["meet-signal"]
