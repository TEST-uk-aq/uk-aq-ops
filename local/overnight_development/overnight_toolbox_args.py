"""Shared strict argument schemas for the local toolbox CLI and MCP."""
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from overnight_policy import PolicyError
from overnight_toolbox import OPERATIONS

Name = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$")]
Revision = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{40}$")]
Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]
Job = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
ExactPath = Annotated[str, StringConstraints(min_length=1,max_length=500)]
Endpoint = Annotated[str, StringConstraints(pattern=r"^(head|index|worktree|[0-9a-f]{40}|archive:\d{4}-\d{2}-\d{2})$")]
SourceEndpoint = Annotated[str, StringConstraints(pattern=r"^(head|index|worktree|[0-9a-f]{40})$")]
Terms = Annotated[list[Annotated[str,StringConstraints(min_length=1,max_length=120,
                                                       pattern=r"^[^\x00-\x1f\x7f]+$")]],Field(max_length=6)]
Paths = Annotated[list[ExactPath],Field(min_length=1,max_length=80)]
SmallPaths = Annotated[list[ExactPath],Field(min_length=1,max_length=40)]
Areas = Annotated[list[Name],Field(max_length=5)]
Timestamp = Annotated[str,StringConstraints(min_length=19,max_length=40)]


class Arguments(BaseModel):
    model_config = ConfigDict(extra="forbid",strict=True,allow_inf_nan=False,hide_input_in_errors=True)
    diagnostics: bool = False


class Paged(Arguments):
    page: Annotated[int,Field(ge=1)] = 1


class Archive(Paged):
    repository: Name
    files: SmallPaths


class ArchivePrepare(Archive):
    expected: Annotated[dict[ExactPath,Digest],Field(max_length=40)] = Field(default_factory=dict)


class Status(Paged):
    repository: Name
    paths: Paths | None = None
    inventory: bool = False


class Changes(Status):
    left: SourceEndpoint = "head"
    right: SourceEndpoint = "worktree"
    stages: bool = False
    job: Job | None = None
    include_unchanged: bool = False

    @model_validator(mode="after")
    def comparison_kind(self):
        if self.job and (self.stages or {"left","right"} & self.model_fields_set):
            raise ValueError("Select job baseline or repository endpoints")
        if self.stages and {"left","right"} & self.model_fields_set:
            raise ValueError("Stages select the endpoints")
        return self


class PairRequest(Paged):
    left_repository: Name
    right_repository: Name | None = None
    live_source: Name | None = None
    left: Endpoint
    right: Endpoint

    @model_validator(mode="after")
    def comparison_scope(self):
        if self.live_source and (self.right_repository or len(self.right)!=40 or len(self.left)!=40):
            raise ValueError("LIVE comparison requires exact committed endpoints")
        return self


class Pair(Arguments):
    old: ExactPath
    new: ExactPath


class FileCompare(PairRequest):
    pairs: Annotated[list[Pair],Field(min_length=1,max_length=20)]
    diff: bool = False


class RepoCompare(PairRequest):
    left: SourceEndpoint
    right: SourceEndpoint
    paths: Paths | None = None
    include_unchanged: bool = False


class Promotion(Paged):
    repository: Name
    test_revision: Revision
    live_source: Name | None = None
    live_revision: Revision | None = None
    files: SmallPaths
    acceptance: Name


class Check(Arguments):
    repository: Name
    endpoint: Annotated[str,StringConstraints(pattern=r"^(worktree|[0-9a-f]{40})$")]
    paths: SmallPaths
    checks: Annotated[list[Name],Field(min_length=1,max_length=4)]
    expected_inputs: Digest | None = None


class Contract(Paged):
    repository: Name
    revision: Revision | None = None
    areas: Areas = Field(default_factory=list)
    paths: Annotated[list[ExactPath],Field(min_length=1,max_length=16)] | None = None
    terms: Terms = Field(default_factory=list)
    line_start: Annotated[int,Field(ge=1,le=20000)] | None = None
    line_end: Annotated[int,Field(ge=1,le=20000)] | None = None

    @model_validator(mode="after")
    def line_range(self):
        if bool(self.line_start)!=bool(self.line_end) or (
                self.line_start and (self.line_end<self.line_start or self.line_end-self.line_start>99 or
                                     not self.paths or len(self.paths)!=1)):
            raise ValueError("A bounded line range requires one exact contract file")
        return self


class Config(RepoCompare):
    paths: Annotated[list[ExactPath],Field(min_length=1,max_length=16)]
    detail_path: ExactPath | None = None


class Dependency(Paged):
    repository: Name
    endpoint: SourceEndpoint = "worktree"
    files: Annotated[list[ExactPath],Field(min_length=1,max_length=20)]
    paths: Paths | None = None
    symbols: Annotated[list[Name],Field(max_length=8)] = Field(default_factory=list)
    direction: Literal["dependencies","dependents"] = "dependencies"
    depth: Annotated[int,Field(ge=1,le=4)] = 1


class Log(Paged):
    source: Name
    job: Job | None = None
    since: Timestamp | None = None
    until: Timestamp | None = None
    record: Name | None = None
    status: Literal["success","failed","partial","unknown","skipped","running_or_unfinished"] | None = None


class Usage(Arguments):
    job: Job | None = None


class Context(Paged):
    repository: Name
    paths: Annotated[list[ExactPath],Field(min_length=1,max_length=30)]
    docs_revision: Revision | None = None
    baseline: SourceEndpoint = "head"
    areas: Areas = Field(default_factory=list)
    terms: Terms = Field(default_factory=list)
    symbols: Annotated[list[Name],Field(max_length=8)] = Field(default_factory=list)
    job: Job | None = None
    snippets: bool = False


SCHEMAS = {
    "archive_ensure": Archive, "archive_status": Archive, "archive_prepare": ArchivePrepare, "archive_verify": Archive,
    "repo_status": Status, "repo_changes": Changes, "file_compare": FileCompare, "repo_compare": RepoCompare,
    "promotion_check": Promotion, "structural_check": Check, "contract_find": Contract,
    "config_compare": Config, "dependency_find": Dependency, "log_summary": Log,
    "usage_status": Usage, "development_context": Context,
}
assert SCHEMAS.keys() == OPERATIONS.keys()


def validate_request(name, value):
    try:
        return SCHEMAS[name].model_validate(value).model_dump(exclude_none=True)
    except ValidationError:
        raise PolicyError("Supply the documented typed toolbox request fields") from None
