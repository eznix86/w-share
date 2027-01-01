#!/usr/bin/env bash
set -uo pipefail

prefix=w-share-blood-linux
image=$prefix-toolchain
main=$prefix-main-$$
root=$(cd "$(dirname "$0")/../../.." && pwd)
logs=$(mktemp -d)
failed=()

cleanup() {
  docker ps -aq --filter "name=^$prefix-.*-$$\$" | xargs -r docker rm -f >/dev/null
  rm -rf "$logs"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

inside() {
  docker exec ${BLOOD_CPU:+-e BLOOD_CPU="$BLOOD_CPU"} -w "$1" "$main" bash -c "$2"
}

report() {
  local name=$1 status=$2
  echo "===== $name: exit $status, ${SECONDS}s ====="
  cat "$logs/$name"
  [ "$status" -eq 0 ] || failed+=("$name")
}

stage() {
  local name=$1
  shift
  "$@" >"$logs/$name" 2>&1
  report "$name" $?
}

comparison() {
  local name=$1
  shift
  "$@" >"$logs/$name" 2>&1
  echo "===== $name (comparison only, does not decide the result): exit $?, ${SECONDS}s ====="
  cat "$logs/$name"
  bun_summary=$(grep -E '^ *[0-9]+ (pass|skip|fail)' "$logs/$name" | xargs)
}

abort() {
  echo "LINUX FAILED: $1"
  exit 1
}

gate_test() {
  inside /work/blood 'set -o pipefail
    BLOOD_NO_VERDICT_CACHE=1 blood test 2>&1 | tee /tmp/test.log | tail -n 15
    status=$?
    grep -q "failed=0" /tmp/test.log && grep -q "refused=0" /tmp/test.log && exit $status
    exit 1'
}

build() {
  inside /work/blood 'blood build w.main --release -o /tmp/w && stat -c "size %s bytes" /tmp/w && ldd /tmp/w'
}

suite() {
  inside /work "set -o pipefail; $1 bun run blood/e2e/run.ts $2 2>&1 | grep -E '\(fail\)|\(skip\)|error:|Expected|Received|^ *[0-9]+ (pass|skip|fail)|^Ran ' "
}

network() {
  inside /work/blood 'status=0
    for suite in */network.e2e.ts localtls/archives.e2e.ts; do
      echo "$suite"
      bun test "./$suite" >/tmp/network.log 2>&1 || status=1
      grep -E "\(fail\)|\(skip\)|error:|Expected|Received|^ *[0-9]+ (pass|skip|fail)" /tmp/network.log
    done
    exit $status'
}

checks() {
  inside /work 'W_SHARE_E2E_SERVER="/tmp/w serve" bun run blood/e2e/linux/checks/run.ts'
}

is_listening() {
  grep -q '"event":"server_started"' <<<"$(docker logs "$1" 2>&1)"
}

stop_as_pid_1() {
  docker cp "$main:/tmp/w" "$logs/w" || return 1
  local signal server status=0 code
  for signal in SIGTERM SIGINT; do
    server=$prefix-pid1-$signal-$$
    docker create --name "$server" -e W_SHARE_TOKEN=e2e-test-token-not-a-secret --entrypoint /tmp/w "$image" \
      serve --domain pid1.test --port 8080 >/dev/null || return 1
    docker cp "$logs/w" "$server:/tmp/w" && docker start "$server" >/dev/null || return 1
    for _ in $(seq 50); do
      is_listening "$server" && break
      sleep 0.1
    done
    if ! is_listening "$server"; then
      echo "FAIL $signal as process 1: the server did not start"
      status=1
      continue
    fi
    docker stop -s "$signal" -t 5 "$server" >/dev/null
    code=$(docker inspect -f '{{.State.ExitCode}}' "$server")
    if [ "$code" = 0 ]; then
      echo "PASS $signal as process 1: exit $code (limit: exit 0 within 5s)"
    else
      echo "FAIL $signal as process 1: exit $code (limit: exit 0 within 5s)"
      status=1
    fi
  done
  return $status
}

cd "$root" || exit 1
docker build -q -f blood/e2e/linux/Dockerfile -t "$image" . || abort "image build"
docker run -d --init --name "$main" "$image" sleep infinity >/dev/null || abort "container start"
git ls-files -z --cached --others --exclude-standard |
  COPYFILE_DISABLE=1 tar --no-xattrs --null -T - -cf - |
  docker exec -i "$main" bash -c 'tar -xf - -C /work && ln -s /deps/node_modules /work/node_modules' ||
  abort "source copy"

stage check inside /work/blood 'blood check'
inside /work/blood 'blood lint' >"$logs/lint" 2>&1 &
lint=$!
gate_test >"$logs/test" 2>&1 &
tests=$!
wait $lint
report lint $?
wait $tests
report test $?

stage build build
[[ " ${failed[*]-} " != *" build "* ]] || abort "${failed[*]}"

stage e2e-blood suite 'W_SHARE_E2E_SERVER="/tmp/w serve"' ''
stage e2e-blood-slow suite 'W_SHARE_E2E_SERVER="/tmp/w serve"' --slow
stage network network
comparison e2e-bun-slow suite '' --slow
stage runtime checks
stage pid1 stop_as_pid_1

[ ${#failed[@]} -eq 0 ] || abort "${failed[*]}"
echo "LINUX OK: check, lint, test, build, e2e, network, runtime checks and process 1 stop passed in ${SECONDS}s. Bun comparison: $bun_summary"
