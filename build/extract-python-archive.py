"""Extract a pinned standalone Python archive with strict paths and data filtering."""
import re
import sys
import tarfile

if not hasattr(tarfile, "data_filter"):
    raise RuntimeError("Build Python must provide tarfile.data_filter; update Python 3.14")

def is_unsafe(path):
    return "\0" in path or "\\" in path or path.startswith("/") or re.match(r"^[a-zA-Z]:", path)

def safe_member(member, destination):
    name = member.name
    if is_unsafe(name) or ".." in name.split("/"):
        raise tarfile.FilterError(f"Refusing unsafe tar archive entry path: {name}")
    # A link may use "..": data_filter refuses one that leads out of the destination.
    if (member.issym() or member.islnk()) and is_unsafe(member.linkname):
        raise tarfile.FilterError(f"Refusing unsafe tar archive link: {name} -> {member.linkname}")
    return tarfile.data_filter(member, destination)

with tarfile.open(sys.argv[1], "r:gz") as archive:
    archive.extractall(sys.argv[2], filter=safe_member)
