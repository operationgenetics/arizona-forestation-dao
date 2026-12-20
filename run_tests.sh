#!/usr/bin/env bash
set -e

echo "Running full Forge test suite (offline)..."

forge test --offline -vvv
