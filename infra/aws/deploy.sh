#!/bin/bash
# Operator side of the AWS pilot deployment. Run from the repository root.
#
#   ./infra/aws/deploy.sh preflight   who am I, where, is the stack there, can I build
#   ./infra/aws/deploy.sh image       build linux/arm64, push to ECR, print the digest
#   ./infra/aws/deploy.sh bundle      upload the host deployment bundle for that digest
#   ./infra/aws/deploy.sh release     image + bundle + deploy, and wait for the result
#   ./infra/aws/deploy.sh run status  run bootstrap.sh on the host (status | rollback)
#   ./infra/aws/deploy.sh backup ...  run backup.sh on the host (backup | list | restore-check)
#   ./infra/aws/deploy.sh tunnel      SSM port forward: 127.0.0.1:14317 -> the pilot
#
# Nothing here creates the stack. `aws cloudformation deploy` does that, once, by
# hand, after the cost review; see infra/aws/README.md.
#
# No secret is read, written or printed by this script. The database password is
# generated on the host and never leaves Parameter Store.
set -euo pipefail

PROFILE="${AWS_PROFILE:-cocurrent}"
REGION="${AWS_REGION:-ap-south-1}"
STACK="${COCURRENT_STACK:-cocurrent-pilot}"

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HOST_DIR="$REPO_ROOT/infra/aws/host"

die() {
	echo "deploy: $*" >&2
	exit 1
}
say() { echo "deploy: $*" >&2; }

aws_() { aws --profile "$PROFILE" --region "$REGION" "$@"; }

stack_output() {
	aws_ cloudformation describe-stacks --stack-name "$STACK" \
		--query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

source_sha() {
	# The exact commit the image is built from. A dirty tree is refused: "which
	# source is running" must have an answer that someone else can check out.
	if ! git -C "$REPO_ROOT" diff --quiet || ! git -C "$REPO_ROOT" diff --cached --quiet; then
		die "the working tree is dirty; commit before building a deployable image"
	fi
	git -C "$REPO_ROOT" rev-parse HEAD
}

# ---------------------------------------------------------------- preflight

cmd_preflight() {
	local identity
	identity="$(aws_ sts get-caller-identity --output json)" ||
		die "not authenticated; run 'aws login --profile $PROFILE' in your own terminal"
	echo "$identity"
	local arn
	arn="$(echo "$identity" | grep -o '"Arn"[^,]*')"
	case "$arn" in
	*":root"*)
		# Not fatal, but it should never be the quiet default: root cannot be
		# scoped, cannot be revoked without changing the account password, and
		# leaves an audit trail that names nobody.
		say "WARNING: this is the account ROOT principal. Create an IAM user or role"
		say "WARNING: with only the permissions this stack needs and use that instead."
		;;
	esac

	docker buildx version >/dev/null 2>&1 || die "docker buildx is required to build linux/arm64"
	aws_ cloudformation describe-stacks --stack-name "$STACK" >/dev/null 2>&1 ||
		die "stack $STACK does not exist in $REGION; create it first (see README.md)"

	echo "region:     $REGION"
	echo "stack:      $STACK"
	echo "instance:   $(stack_output InstanceId)"
	echo "public ip:  $(stack_output PublicIp)"
	echo "ecr:        $(stack_output EcrRepositoryUri)"
	echo "bucket:     $(stack_output PrivateBucketName)"
	echo "source sha: $(source_sha)"
}

# -------------------------------------------------------------------- image

cmd_image() {
	local repo sha tag digest arch
	repo="$(stack_output EcrRepositoryUri)"
	[ -n "$repo" ] || die "the stack has no EcrRepositoryUri output"
	sha="$(source_sha)"
	tag="$repo:$sha"

	aws_ ecr get-login-password | docker login --username AWS --password-stdin "${repo%%/*}"

	# The instance is Graviton. Building for the wrong architecture produces an
	# image that pulls fine and then exits on `exec format error`, so the
	# platform is named on the build and CHECKED on the result.
	say "building $tag for linux/arm64"
	docker buildx build --platform linux/arm64 \
		-f "$REPO_ROOT/infra/Dockerfile" -t "$tag" --push "$REPO_ROOT"

	arch="$(docker buildx imagetools inspect "$tag" --format '{{range .Manifest.Manifests}}{{.Platform.OS}}/{{.Platform.Architecture}} {{end}}' 2>/dev/null ||
		echo "")"
	case " $arch " in
	*" linux/arm64 "*) ;;
	*)
		# Structural, not a substring: "linux/arm64".endsWith("64") is true for
		# the wrong platform too, so the whole os/arch pair is matched.
		[ -z "$arch" ] || die "the pushed image is $arch, not linux/arm64"
		;;
	esac

	digest="$(aws_ ecr describe-images --repository-name "${repo#*/}" \
		--image-ids "imageTag=$sha" --query 'imageDetails[0].imageDigest' --output text)"
	[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "ECR did not return a digest for $sha"

	echo "$repo@$digest"
}

# ------------------------------------------------------------------- bundle

cmd_bundle() {
	local image="${1:-}" bucket staging
	[ -n "$image" ] || die "usage: deploy.sh bundle <repository@sha256:...>"
	bucket="$(stack_output PrivateBucketName)"
	[ -n "$bucket" ] || die "the stack has no PrivateBucketName output"

	staging="$(mktemp -d)"
	trap 'rm -rf "$staging"' RETURN
	cp "$HOST_DIR"/* "$staging/"
	{
		echo "# Written by infra/aws/deploy.sh. No secret belongs in this file."
		echo "COCURRENT_IMAGE=$image"
		echo "COCURRENT_SOURCE_SHA=$(source_sha)"
		echo "COCURRENT_RELEASED_AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
	} >"$staging/release.env"

	tar -czf "$staging/bundle.tar.gz" -C "$staging" \
		--exclude bundle.tar.gz compose.aws.yaml Caddyfile bootstrap.sh backup.sh release.env
	aws_ s3 cp --sse AES256 "$staging/bundle.tar.gz" "s3://$bucket/deploy/bundle.tar.gz"
	say "bundle uploaded for $image"
}

# ------------------------------------------------------------------- remote

# One SSM command, waited on, with its output printed. `send-command` returns
# immediately, so without the wait a failed deploy looks like a successful one.
remote() {
	local instance id status payload
	instance="$(stack_output InstanceId)"
	# --cli-input-json rather than the `commands=[...]` shorthand: the shorthand
	# splits on commas, so a perfectly ordinary shell command would be silently
	# torn into several.
	payload="$(mktemp)"
	trap 'rm -f "$payload"' RETURN
	python3 - "$instance" "$*" >"$payload" <<'JSON'
import json, sys
print(json.dumps({
    "InstanceIds": [sys.argv[1]],
    "DocumentName": "AWS-RunShellScript",
    "Comment": "cocurrent deploy"[:100],
    "Parameters": {"commands": [sys.argv[2]]},
}))
JSON
	id="$(aws_ ssm send-command --cli-input-json "file://$payload" \
		--query 'Command.CommandId' --output text)"
	say "ssm command $id on $instance"
	aws_ ssm wait command-executed --command-id "$id" --instance-id "$instance" || true
	status="$(aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
		--query Status --output text)"
	aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
		--query StandardOutputContent --output text
	aws_ ssm get-command-invocation --command-id "$id" --instance-id "$instance" \
		--query StandardErrorContent --output text >&2
	[ "$status" = "Success" ] || die "the remote command finished as $status"
}

cmd_release() {
	local image
	image="$(cmd_image | tail -1)"
	say "image $image"
	cmd_bundle "$image"
	remote "cocurrent-fetch && /opt/cocurrent/staging/bootstrap.sh deploy"
}

cmd_tunnel() {
	local instance
	instance="$(stack_output InstanceId)"
	say "forwarding 127.0.0.1:14317 -> the pilot on $instance; Ctrl-C to stop"
	say "pair with: cocurrent-pilot pair --project <id> --origin http://127.0.0.1:14317"
	aws_ ssm start-session --target "$instance" \
		--document-name AWS-StartPortForwardingSession \
		--parameters '{"portNumber":["4325"],"localPortNumber":["14317"]}'
}

case "${1:-}" in
preflight) cmd_preflight ;;
image) cmd_image ;;
bundle) cmd_bundle "${2:-}" ;;
release) cmd_release ;;
run)
	shift
	remote "/opt/cocurrent/current/bootstrap.sh $*"
	;;
backup)
	shift
	remote "/opt/cocurrent/current/backup.sh $*"
	;;
tunnel) cmd_tunnel ;;
*) die "usage: deploy.sh preflight|image|bundle|release|run <args>|backup <args>|tunnel" ;;
esac
