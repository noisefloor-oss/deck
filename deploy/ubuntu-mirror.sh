#!/bin/sh
set -eu

# Change only the Ubuntu transport endpoints. Suite selection, archive keys
# and APT signature verification stay with the distribution configuration.
root=${1:-/etc/apt}
case ${2:-mit} in
  update)
    # APT otherwise reports missing indexes as warnings and installs from stale lists.
    # Try Ubuntu first so an unavailable MIT mirror cannot block the browser build.
    for mode in ubuntu mit; do
      sh "$0" "$root" "$mode"
      if apt-get -o Acquire::Retries=0 -o APT::Update::Error-Mode=any -o Acquire::https::Timeout=30 update; then
        exit 0
      fi
    done
    exit 1
    ;;
  ubuntu)
    set -- \
      -e 's#https?://(ports\.ubuntu\.com|mirrors\.mit\.edu)/ubuntu-ports([/[:space:]]|$)#https://ports.ubuntu.com/ubuntu-ports\2#g' \
      -e 's#https?://(azure\.archive\.ubuntu\.com|archive\.ubuntu\.com|mirrors\.mit\.edu)/ubuntu([/[:space:]]|$)#https://archive.ubuntu.com/ubuntu\2#g' \
      -e 's#http://security\.ubuntu\.com/ubuntu([/[:space:]]|$)#https://security.ubuntu.com/ubuntu\1#g'
    ;;
  mit)
    set -- \
      -e 's#https?://ports\.ubuntu\.com/ubuntu-ports([/[:space:]]|$)#https://mirrors.mit.edu/ubuntu-ports\1#g' \
      -e 's#https?://(azure\.archive|archive|security)\.ubuntu\.com/ubuntu([/[:space:]]|$)#https://mirrors.mit.edu/ubuntu\2#g'
    ;;
  ports)
    set -- -e 's#https?://(ports\.ubuntu\.com|mirrors\.mit\.edu)/ubuntu-ports([/[:space:]]|$)#https://ports.ubuntu.com/ubuntu-ports\2#g'
    ;;
  *)
    echo "unknown Ubuntu mirror mode: $2" >&2
    exit 2
    ;;
esac
for source in "$root/apt-mirrors.txt" "$root/apt-mirrors-security.txt" "$root/sources.list" "$root/sources.list.d/"*.list "$root/sources.list.d/"*.sources; do
  [ -f "$source" ] || continue
  sed -E -i "$@" "$source"
done
