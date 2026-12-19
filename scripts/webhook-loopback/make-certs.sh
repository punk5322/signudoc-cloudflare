#!/usr/bin/env bash
# Makes a disposable certificate authority and a leaf certificate for the IP
# address 203.0.113.10, valid 7 days, in the folder given. SignuDoc's server
# trusts the authority through NODE_EXTRA_CA_CERTS; nothing else does. Delete
# the folder after the run.
set -euo pipefail
dir=${1:?usage: make-certs.sh <folder>}
mkdir -p "$dir" && chmod 700 "$dir" && cd "$dir"
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -subj "/CN=Paired run disposable CA" \
  -keyout ca.key -out ca.pem 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=203.0.113.10" \
  -keyout leaf.key -out leaf.csr 2>/dev/null
printf 'subjectAltName=IP:203.0.113.10\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' > leaf.ext
openssl x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 7 \
  -extfile leaf.ext -out leaf.pem 2>/dev/null
rm -f leaf.csr leaf.ext ca.srl
echo "made ca.pem, leaf.pem and their keys in $dir"
