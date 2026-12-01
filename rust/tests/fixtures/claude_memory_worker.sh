# Deterministic native-side memory/attachment fixture. Keep the stream unchanged
# for Rust's rich JSON assertions. Parse only the two trusted generated UUIDs.
set -f
printf '%s\n' PULT_CLAUDE_FIXTURE_PRE_IMPORT >&2
fixture_dir=$1
fixture_mode=$2
shift 2
native_id=
while [ "$#" -gt 0 ]; do
    case "$1" in
        --session-id|--resume)
            native_id=$2
            break
            ;;
    esac
    shift
done
case "$native_id" in
    ''|*[!0-9a-f-]*) exit 2 ;;
esac
case "$fixture_mode" in
    normal|memory-observe) permission_mode='"manual"' ;;
    malformed-mode) permission_mode='{"mode":"manual"}' ;;
    *) exit 3 ;;
esac
printf '%s\n' PULT_CLAUDE_FIXTURE_POST_IMPORT >&2
# A denied turn can stop the fixture during startup. Publish only a complete PID.
printf '%s' "$$" > "$fixture_dir/provider.pid.tmp"
/bin/mv -f "$fixture_dir/provider.pid.tmp" "$fixture_dir/provider.pid"

step() {
    if [ "$fixture_mode" = memory-observe ]; then
        printf '%s' "$1" > "$fixture_dir/fixture-step"
    fi
}
step started
while IFS= read -r payload; do
    step input-read
    case "$payload" in
        *'"uuid":"'*)
            tail=${payload##*'"uuid":"'}
            input_id=${tail%%'"'*}
            ;;
        *) exit 4 ;;
    esac
    case "$input_id" in
        ''|*[!0-9a-f-]*) exit 5 ;;
    esac
    step input-decoded
    printf '%s' "$payload" > "$fixture_dir/input.json"
    step input-saved
    printf '{"type":"system","subtype":"init","permissionMode":%s,"session_id":"%s"}\n' "$permission_mode" "$native_id"
    step init-written
    printf '{"type":"command_lifecycle","command_uuid":"%s","state":"started","session_id":"%s"}\n' "$input_id" "$native_id"
    step ack-written
    printf '{"type":"result","is_error":false,"terminal_reason":"completed","result":"fixture result","num_turns":1,"user_message_uuids":["%s"],"session_id":"%s"}\n' "$input_id" "$native_id"
    step result-written
done
