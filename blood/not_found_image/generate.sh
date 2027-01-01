#!/bin/sh
set -eu
cd "$(dirname "$0")"
{
    printf 'namespace not_found_image\n\npub fn data_uri() -> str {\n    "data:image/webp;base64,'
    base64 < 404.webp | tr -d '\n'
    printf '"\n}\n'
} > not_found_image.blood
