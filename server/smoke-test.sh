#!/bin/sh
# Smoke test: hits every endpoint against a running server and prints
# status codes. Needs a live server (see README.md "Run it locally").
# Usage: BASE_URL=http://localhost:3000 sh smoke-test.sh
set -eu
BASE="${BASE_URL:-http://localhost:3000}"
ALICE="smoke_alice_$(date +%s)"
BOB="smoke_bob_$(date +%s)"

echo "== health =="
curl -s -o /dev/null -w "%{http_code}\n" "$BASE/health"

echo "== createroom (Alice) =="
CODE=$(curl -s -X POST "$BASE/api/createroom" -H 'Content-Type: application/json' \
  -d "{\"playerToken\":\"$ALICE\",\"name\":\"Alice\"}" | node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>console.log(JSON.parse(d).code))")
echo "room code: $CODE"

echo "== joinroom (Bob) =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/joinroom" -H 'Content-Type: application/json' \
  -d "{\"playerToken\":\"$BOB\",\"name\":\"Bob\",\"code\":\"$CODE\"}"

echo "== makemove (Alice 0,0) =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/makemove" -H 'Content-Type: application/json' \
  -d "{\"code\":\"$CODE\",\"playerToken\":\"$ALICE\",\"x\":0,\"y\":0}"

echo "== makemove out of turn (Alice again -> expect 409) =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/makemove" -H 'Content-Type: application/json' \
  -d "{\"code\":\"$CODE\",\"playerToken\":\"$ALICE\",\"x\":1,\"y\":0}"

echo "== getroomstate =="
curl -s -X POST "$BASE/api/getroomstate" -H 'Content-Type: application/json' \
  -d "{\"code\":\"$CODE\",\"playerToken\":\"$ALICE\"}" | head -c 300; echo

echo "== getleaderboard =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/getleaderboard" -H 'Content-Type: application/json' \
  -d "{\"playerToken\":\"$ALICE\"}"

echo "== getprofile =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/getprofile" -H 'Content-Type: application/json' \
  -d "{\"playerToken\":\"$ALICE\"}"

echo "== leaveroom (Bob forfeits) =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/leaveroom" -H 'Content-Type: application/json' \
  -d "{\"code\":\"$CODE\",\"playerToken\":\"$BOB\"}"

echo "== findmatch (Alice, nobody waiting -> new room) =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/findmatch" -H 'Content-Type: application/json' \
  -d "{\"playerToken\":\"$ALICE\",\"name\":\"Alice\"}"

echo "== uploadavatar validation (too-short base64 -> expect 400) =="
curl -s -o /dev/null -w "%{http_code}\n" -X POST "$BASE/api/uploadavatar" -H 'Content-Type: application/json' \
  -d "{\"playerToken\":\"$ALICE\",\"dataBase64\":\"aaaa\",\"mimeType\":\"image/jpeg\"}"

echo "smoke test done."
