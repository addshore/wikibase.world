# Sourced by the Bash workflow steps. Pass only fixed variable names, never
# pasted text. Trim in place before deciding which CLI arguments to include.
trim_edges() {
    local -n input="$1"
    # Remove the whitespace prefix and suffix, leaving the middle untouched.
    input="${input#"${input%%[![:space:]]*}"}"
    input="${input%"${input##*[![:space:]]}"}"
}

trim_inputs() {
    local name
    for name in "$@"; do
        # A genuinely empty field keeps its documented default. Don't turn
        # whitespace-only restrictions into an unrestricted write or scan.
        [[ -n ${!name} ]] || continue
        trim_edges "$name"
        if [[ -z ${!name} || ${!name} == *$'\n'* || ${!name} == *$'\r'* ]]; then
            echo "Expected a single nonblank line for $name, or leave the field empty." >&2
            return 1
        fi
    done
}
