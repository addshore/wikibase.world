# Sourced by both routing and small-run steps. Validate inputs before
# selecting a workflow or making network requests. No user input is code.
source .github/scripts/trim-inputs.sh

link_discovery_inputs() {
    trim_inputs SELECTION LIMIT AFTER ITEMS ALLOWLIST LEGACY_PAGES || return 1
    SELECTION="${SELECTION:-auto}"
    if [[ "$SELECTION" == "auto" ]]; then
        if [[ -n "$ITEMS" ]]; then SELECTION=explicit
        elif [[ -n "$AFTER" ]]; then SELECTION=sequential
        else SELECTION=random
        fi
    fi
    for flag in "$DATA_LINKS" "$COMMUNITY_LINKS" "$EXHAUSTIVE" "$WRITE"; do
        if [[ "$flag" != true && "$flag" != false ]]; then
            echo "Invalid boolean link discovery input." >&2
            return 1
        fi
    done
    args=()
    ROUTE=single
    if [[ "$SELECTION" == all ]]; then
        if [[ -n "$AFTER$ITEMS$ALLOWLIST$LEGACY_PAGES" || "$EXHAUSTIVE" == true || ( -n "$LIMIT" && "$LIMIT" != 5 ) ]]; then
            echo "All scans every eligible wiki via the batch matrix; remove Items, After, Allowlist, Legacy pages, Exhaustive and any custom limit." >&2
            return 1
        fi
        if [[ "$DATA_LINKS" == false && "$COMMUNITY_LINKS" == false ]]; then
            echo "Select at least one link category." >&2
            return 1
        fi
        ROUTE=matrix
        return 0
    fi
    # Large random selections can use the same matrix planner. Restrictions
    # supported only by the single job must never be silently discarded.
    LIMIT="${LIMIT:-5}"
    if [[ "$SELECTION" == random && "$LIMIT" =~ ^[1-9][0-9]{0,3}$ ]] && (( LIMIT > 25 )); then
        if (( LIMIT > 6400 )) || [[ -n "$AFTER$ITEMS$ALLOWLIST$LEGACY_PAGES" || "$EXHAUSTIVE" == true ||
            ( "$DATA_LINKS" == false && "$COMMUNITY_LINKS" == false ) ]]; then
            echo "Random matrix mode requires limit 26–6400, at least one link category, and no Items, After, Allowlist, Legacy pages or Exhaustive." >&2
            return 1
        fi
        ROUTE=matrix
        return 0
    fi
    # The CLI also validates the chosen selection and all restrictions.
    LIMIT="${LIMIT:-5}"
    args=("--selection=$SELECTION" "--limit=$LIMIT" "--data-links=$DATA_LINKS" "--community-links=$COMMUNITY_LINKS")
    if [[ -n "$AFTER" ]]; then args+=("--after=$AFTER"); fi
    if [[ -n "$ITEMS" ]]; then args+=("--items=$ITEMS"); fi
    if [[ -n "$ALLOWLIST" ]]; then args+=("--allowlist=$ALLOWLIST"); fi
    if [[ -n "$LEGACY_PAGES" ]]; then args+=("--legacy-pages=$LEGACY_PAGES"); fi
    if [[ "$EXHAUSTIVE" == true ]]; then args+=(--exhaustive); fi
    if [[ "$WRITE" == true ]]; then args+=(--write); fi
    case "$SELECTION" in
        random|sequential|explicit) ;;
        *) echo "Invalid link discovery selection." >&2; return 1 ;;
    esac
}
