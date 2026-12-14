"""Bounded R2 I/O. The serving pointer is the single source commit point."""
import gzip
import hashlib
import io
import json

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from configuration import require
from reports import scalar

HEAD_LIMIT = 64 * 1024
FACT_LIMIT = 96 * 1024 * 1024
SNAPSHOT_LIMIT = 16 * 1024 * 1024


def json_bytes(value):
    return json.dumps(value, default=scalar, sort_keys=True, ensure_ascii=False,
                      separators=(',', ':')).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def zipped(data):
    return gzip.compress(data, compresslevel=6, mtime=0)


def unzip(data, limit):
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
        raw = stream.read(limit + 1)
        require(len(raw) <= limit, 'OBJECT_LIMIT')
    return json.loads(raw)


class Bucket:
    def __init__(self, endpoint, bucket, credentials):
        self.bucket = bucket
        self.s3 = boto3.client(
            's3', endpoint_url=endpoint, region_name='auto',
            aws_access_key_id=credentials['access_key_id'],
            aws_secret_access_key=credentials['secret_access_key'],
            config=Config(connect_timeout=10, read_timeout=45,
                          retries={'total_max_attempts': 3, 'mode': 'standard'},
                          request_checksum_calculation='when_required',
                          response_checksum_validation='when_required',
                          s3={'addressing_style': 'path'}),
        )

    def read(self, key, limit, *, missing=False, verify=False):
        try:
            obj = self.s3.get_object(Bucket=self.bucket, Key=key)
        except ClientError as exc:
            if missing and exc.response['Error']['Code'] in ('NoSuchKey', '404'):
                return None, None
            raise
        with obj['Body'] as body:
            require(0 < obj['ContentLength'] <= limit, 'OBJECT_LIMIT')
            raw = body.read(limit + 1)
            require(len(raw) == obj['ContentLength'], 'OBJECT_LENGTH')
        if verify:
            require(obj.get('Metadata', {}).get('sha256') == digest(raw), 'STATE_HASH')
        return raw, obj['ETag']

    def write(self, key, raw, *, previous=None, sha=None):
        condition = {'IfMatch': previous} if previous else {'IfNoneMatch': '*'}
        try:
            self.s3.put_object(Bucket=self.bucket, Key=key, Body=raw,
                               ContentType='application/octet-stream',
                               Metadata={'sha256': sha or digest(raw)}, **condition)
        except Exception:
            # A retry can receive 412 after the original request committed.
            # The run/version makes each intended write unique.
            current, _ = self.read(key, len(raw), missing=True)
            if current != raw:
                raise
