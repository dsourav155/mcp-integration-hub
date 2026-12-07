# Webhook intake: a static Go binary in a distroless image (no shell, no
# package manager), running as an unprivileged user. Build from ingress/:
#   docker build -t hub-ingress ingress
# Base images are pinned by digest; update tag and digest together.

FROM golang:1.27.4-bookworm@sha256:ce59b41415e2524ae99926fe1f37ce48ba8c194dcbd2a56a65436cdcefa2bd34 AS build
WORKDIR /src
# Use the Go in this image; never download another toolchain at build time.
ENV GOTOOLCHAIN=local CGO_ENABLED=0
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY *.go ./
RUN go build -trimpath -ldflags="-s -w" -o /out/ingress .

FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
COPY --from=build /out/ingress /ingress
USER nonroot:nonroot
# The hosting platform sets PORT; the intake then listens on 0.0.0.0:$PORT.
ENV PORT=8081
EXPOSE 8081
ENTRYPOINT ["/ingress"]
