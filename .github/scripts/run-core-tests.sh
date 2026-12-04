#!/usr/bin/env bash
set -euo pipefail

scope=full
ignore='[/\\]tests[/\\]hr[/\\]scripts[/\\]hrCutoverTools\.test\.js$'
if [[ -n "${BASE_SHA:-}" ]]; then
  scope=$(node .github/scripts/draft-test-scope.cjs "$BASE_SHA")
  postman_pattern=$(node .github/scripts/draft-test-scope.cjs --postman-ignore-pattern)
  ignore+="|$postman_pattern"
fi
echo "System test scope: $scope"
if [[ "$scope" == docs ]]; then
  exit 0
fi

configured_ignores=$(node -p 'require("./package.json").jest.testPathIgnorePatterns.join("\n")')
mapfile -t ignore_patterns <<< "$configured_ignores"
args=(--maxWorkers=2 --silent --testPathIgnorePatterns "${ignore_patterns[@]}" "$ignore")
if [[ "$scope" == targeted ]]; then
  paths=$(npx jest "${args[@]}" --changedSince="$BASE_SHA" --listTests)
  if [[ -n "$paths" ]]; then
    mapfile -t tests <<< "$paths"
    npx jest "${args[@]}" "$@" --passWithNoTests --runTestsByPath "${tests[@]}"
    exit 0
  fi
  echo 'No related system tests found, running the full system suite.'
fi

npx jest "${args[@]}" "$@"
