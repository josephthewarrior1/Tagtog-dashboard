"""Fetch the TAGTOG clone sources and optionally build local Docker images."""
import argparse
from pathlib import Path
import subprocess
import sys

BRANCH = "tagtog"
REPOS = {
    "portal": "josephthewarrior1/Tagtog-dashboard",
    "crm-be": "josephthewarrior1/Crm_Kimcommunication_be",
    "crm-fe": "josephthewarrior1/Crm_Kimcommunication_fe",
    "pms-be": "juanemael/pms_be",
    "pms-fe": "juanemael/pms_fe",
    "ems": "josephthewarrior1/ems-v2",
}
PRODUCTS = {
    "portal": ["portal"], "crm": ["crm-be", "crm-fe"],
    "pms": ["pms-be", "pms-fe"], "ems": ["ems"], "all": list(REPOS),
}


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-C", str(repo), *args], text=True
    ).strip()


def remotes(slug):
    return {
        "https": "https://github.com/" + slug + ".git",
        "ssh": "git@github.com:" + slug + ".git",
    }


def verify_checkout(path, slug):
    # A nested folder inside a different Git worktree must never pass.
    if Path(git(path, "rev-parse", "--show-toplevel")).resolve() != path.resolve():
        raise ValueError(f"{path} bukan root checkout Git.")
    allowed = set(remotes(slug).values()) | {"ssh://git@github.com/" + slug + ".git"}
    url = git(path, "remote", "get-url", "origin").rstrip("/")
    if not any(url == target or url + ".git" == target for target in allowed):
        raise ValueError(f"{path}: origin harus mengarah ke github.com/{slug}.")
    if git(path, "branch", "--show-current") != BRANCH:
        raise ValueError(f"{path}: checkout harus berada di branch {BRANCH}.")
    if git(path, "rev-parse", "--abbrev-ref", "@{upstream}") != "origin/" + BRANCH:
        raise ValueError(f"{path}: upstream harus origin/{BRANCH}.")
    if git(path, "status", "--porcelain", "--untracked-files=normal"):
        raise ValueError(f"{path}: simpan perubahan lokal sebelum memperbarui checkout.")


def update(root, key, transport):
    path = root / key
    slug = REPOS[key]
    if path.exists():
        verify_checkout(path, slug)
        subprocess.run(["git", "-C", str(path), "pull", "--ff-only", "origin", BRANCH], check=True)
        if git(path, "rev-parse", "HEAD") != git(path, "rev-parse", "FETCH_HEAD"):
            raise ValueError(f"{path}: ada commit lokal di luar origin/{BRANCH}.")
    else:
        protocol = transport or ("ssh" if key.startswith("pms-") else "https")
        subprocess.run(["git", "clone", "--single-branch", "--branch", BRANCH,
                        remotes(slug)[protocol], str(path)], check=True)
        verify_checkout(path, slug)
    revision = git(path, "rev-parse", "--short=12", "HEAD")
    print(f"{key}  {revision}", flush=True)
    return revision


# Dockerfile and build context paths are relative to the corresponding checkout.
def build(key, repo, revision):
    profiles = {
        "portal": [("portal", ".", "docker/local/portal.Dockerfile", [])],
        "crm-be": [("crm-api", ".", "profiles/shared-office/Dockerfile", [])],
        "crm-fe": [("crm-web", ".", "integrations/tagtog/Dockerfile", [
            "TAGTOG_PORTAL_URL", "CRM_TAGTOG_CALLBACK_URL", "CRM_TAGTOG_SETTINGS_EMBED_ORIGIN"
        ])],
        "pms-be": [("pms-api", ".", "Dockerfile", ["TAGTOG_BUILD_PROFILE=shared-office"])],
        "pms-fe": [("pms-web", ".", "Dockerfile", [
            "TAGTOG_BUILD_PROFILE=shared-office", "TAGTOG_PORTAL_URL",
            "PMS_TAGTOG_CALLBACK_URL", "PMS_TAGTOG_SETTINGS_EMBED_ORIGIN",
            "NEXT_PUBLIC_API_BASE_URL", "NEXT_PUBLIC_ONLYOFFICE_URL"
        ])],
        "ems": [
            ("iam", "EMS-Source/EMS-IAM", "Dockerfile", []),
            ("ems-api", "EMS-Source/EMS-API", "Dockerfile", ["TAGTOG_SHARED_OFFICE=true"]),
            ("ems-web", "EMS-Source/TAGTOG-Web", "Dockerfile", []),
        ],
    }
    for name, context, dockerfile, args in profiles[key]:
        context = repo / context
        command = ["docker", "build", "-f", str(context / dockerfile)]
        for arg in args:
            command += ["--build-arg", arg]
        tag = f"tagtog/{name}:{revision}"
        subprocess.run(command + ["-t", tag, str(context)], check=True)
        print(tag, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("product", choices=PRODUCTS)
    parser.add_argument("--root", type=Path,
                        default=Path(__file__).resolve().parents[2],
                        help="parent directory of the per-repository checkouts")
    parser.add_argument("--transport", choices=["https", "ssh"],
                        help="Git transport for new checkouts")
    parser.add_argument("--build", action="store_true",
                        help="build images locally with the shared-office profile")
    options = parser.parse_args()
    root = options.root.resolve()
    root.mkdir(parents=True, exist_ok=True)
    keys = PRODUCTS[options.product]
    for key in keys:
        if (root / key).exists():
            verify_checkout(root / key, REPOS[key])
    revisions = {key: update(root, key, options.transport) for key in keys}
    if options.build:
        for key in keys:
            build(key, root / key, revisions[key])


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
