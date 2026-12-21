#!/bin/sh
# Requires jq, openssl and curl. Pass credentials through stdin, not argv.
set -eu
file="$HOME/.config/kitestring/access.json"
url=$(jq -er '.url | select(test("^https://[a-zA-Z0-9.-]+/v1/traces$"))' "$file")
trace=$(openssl rand -hex 16)
span=$(openssl rand -hex 8)
end=$(date +%s)
start=$((end-1))
body='{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"custom-harness"}}]},"scopeSpans":[{"scope":{"name":"example"},"spans":[{"traceId":"'$trace'","spanId":"'$span'","name":"invoke_agent example","kind":1,"startTimeUnixNano":"'$start'000000000","endTimeUnixNano":"'$end'000000000","attributes":[{"key":"gen_ai.operation.name","value":{"stringValue":"invoke_agent"}},{"key":"gen_ai.agent.name","value":{"stringValue":"example"}},{"key":"gen_ai.agent.id","value":{"stringValue":"example"}}]}]}]}]}'
status=$(jq -er '
  if .token and (.clientId or .clientSecret) then error("Mixed authentication methods")
  elif .token then "Authorization: Bearer " + .token
  else "CF-Access-Client-Id: " + .clientId, "CF-Access-Client-Secret: " + .clientSecret end
' "$file" |
  curl -q -sS --max-time 10 -o /dev/null -w '%{http_code}' --header @- -H 'Content-Type: application/json' --data-binary "$body" "$url")
case "$status" in
  2??) echo "Accepted $trace" ;;
  *) echo "Trace rejected (HTTP $status)" >&2; exit 1 ;;
esac
