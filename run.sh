#!/usr/bin/env bash
cd "$(dirname "$(readlink -f "$0")")/app" && exec npm start -- "$@"
