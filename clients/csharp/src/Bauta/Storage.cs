using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Bauta
{
    /// <summary>On-the-fly image transformation (JPEG, PNG, GIF, WebP and AVIF sources).</summary>
    public sealed class TransformOptions
    {
        /// <summary>1–2500 pixels.</summary>
        public int? Width { get; set; }
        /// <summary>1–2500 pixels.</summary>
        public int? Height { get; set; }
        /// <summary>cover (default), contain or fill.</summary>
        public string? Resize { get; set; }
        /// <summary>20–100.</summary>
        public int? Quality { get; set; }
        /// <summary>origin (default), webp, avif, jpeg or png.</summary>
        public string? Format { get; set; }

        internal List<(string, string)> Query()
        {
            var q = new List<(string, string)>();
            if (Width != null) q.Add(("width", Width.Value.ToString(CultureInfo.InvariantCulture)));
            if (Height != null) q.Add(("height", Height.Value.ToString(CultureInfo.InvariantCulture)));
            if (Resize != null) q.Add(("resize", Resize));
            if (Quality != null) q.Add(("quality", Quality.Value.ToString(CultureInfo.InvariantCulture)));
            if (Format != null) q.Add(("format", Format));
            return q;
        }

        internal Dictionary<string, object?> Body()
        {
            var d = new Dictionary<string, object?>();
            if (Width != null) d["width"] = Width;
            if (Height != null) d["height"] = Height;
            if (Resize != null) d["resize"] = Resize;
            if (Quality != null) d["quality"] = Quality;
            if (Format != null) d["format"] = Format;
            return d;
        }
    }

    /// <summary>A URL that lets whoever holds it upload one object.</summary>
    public sealed class SignedUpload
    {
        internal SignedUpload(string signedUrl, string token, string path)
        {
            SignedUrl = signedUrl;
            Token = token;
            Path = path;
        }

        /// <summary>The full URL.</summary>
        public string SignedUrl { get; }
        /// <summary>The token, for UploadToSignedUrlAsync.</summary>
        public string Token { get; }
        /// <summary>The object path.</summary>
        public string Path { get; }
    }

    /// <summary>Buckets and files. Access is checked by row-level security policies on storage.objects.</summary>
    public sealed class StorageClient
    {
        private readonly Http _http;

        internal StorageClient(Http http) => _http = http;

        /// <summary>The files in a bucket.</summary>
        public BucketClient From(string bucket) => new BucketClient(_http, bucket);

        /// <summary>The buckets you can see.</summary>
        public Task<JsonElement> ListBucketsAsync(CancellationToken ct = default) => _http.RequestJsonAsync("GET", "/storage/v1/bucket", ct: ct);

        /// <summary>One bucket.</summary>
        public Task<JsonElement> GetBucketAsync(string id, CancellationToken ct = default) =>
            _http.RequestJsonAsync("GET", "/storage/v1/bucket/" + Http.Encode(id), ct: ct);

        /// <summary>Create a bucket. <paramref name="fileSizeLimit"/> is in bytes.</summary>
        public async Task CreateBucketAsync(string id, bool isPublic = false, long? fileSizeLimit = null, IEnumerable<string>? allowedMimeTypes = null,
            CancellationToken ct = default) =>
            await _http.RequestAsync("POST", "/storage/v1/bucket", BautaJson.Obj(("id", id), ("public", isPublic), ("file_size_limit", fileSizeLimit),
                ("allowed_mime_types", allowedMimeTypes?.ToList())), ct: ct).ConfigureAwait(false);

        /// <summary>Change a bucket.</summary>
        public async Task UpdateBucketAsync(string id, bool isPublic = false, long? fileSizeLimit = null, IEnumerable<string>? allowedMimeTypes = null,
            CancellationToken ct = default) =>
            await _http.RequestAsync("PUT", "/storage/v1/bucket/" + Http.Encode(id), BautaJson.Obj(("public", isPublic), ("file_size_limit", fileSizeLimit),
                ("allowed_mime_types", allowedMimeTypes?.ToList())), ct: ct).ConfigureAwait(false);

        /// <summary>Remove every file in a bucket.</summary>
        public async Task EmptyBucketAsync(string id, CancellationToken ct = default) =>
            await _http.RequestAsync("POST", "/storage/v1/bucket/" + Http.Encode(id) + "/empty", ct: ct).ConfigureAwait(false);

        /// <summary>Delete an empty bucket.</summary>
        public async Task DeleteBucketAsync(string id, CancellationToken ct = default) =>
            await _http.RequestAsync("DELETE", "/storage/v1/bucket/" + Http.Encode(id), ct: ct).ConfigureAwait(false);
    }

    /// <summary>The files in one bucket.</summary>
    public sealed class BucketClient
    {
        private readonly Http _http;

        internal BucketClient(Http http, string bucket)
        {
            _http = http;
            Bucket = bucket;
        }

        /// <summary>The bucket id.</summary>
        public string Bucket { get; }

        private string ObjectPath(string path, string kind = "") => "/storage/v1/object/" + kind + Http.Encode(Bucket) + "/" + Http.EncodePath(path);

        private string RenderPath(string path, string access) => "/storage/v1/render/image/" + access + "/" + Http.Encode(Bucket) + "/" + Http.EncodePath(path);

        private static Dictionary<string, string> Headers(bool upsert, string? cacheControl)
        {
            var h = new Dictionary<string, string>();
            if (upsert) h["x-upsert"] = "true";
            if (cacheControl != null) h["cache-control"] = cacheControl;
            return h;
        }

        private static HttpContent Content(byte[] bytes, string contentType)
        {
            var c = new ByteArrayContent(bytes);
            c.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
            return c;
        }

        private static HttpContent Content(Stream stream, string contentType)
        {
            var c = new StreamContent(stream);
            c.Headers.ContentType = MediaTypeHeaderValue.Parse(contentType);
            return c;
        }

        private async Task<JsonElement> SendJson(string method, string path, HttpContent content, IEnumerable<(string, string)>? query,
            Dictionary<string, string> headers, bool anonymous, CancellationToken ct)
        {
            using var res = await _http.SendAsync(method, path, content, query, headers, anonymous, ct: ct).ConfigureAwait(false);
            return BautaJson.Parse(await res.Content.ReadAsByteArrayAsync().ConfigureAwait(false));
        }

        /// <summary>Upload bytes. Returns {Key, Id}.</summary>
        public Task<JsonElement> UploadAsync(string path, byte[] bytes, string contentType = "application/octet-stream", bool upsert = false,
            string? cacheControl = null, CancellationToken ct = default) =>
            SendJson("POST", ObjectPath(path), Content(bytes, contentType), null, Headers(upsert, cacheControl), false, ct);

        /// <summary>Upload from a stream (a file, a camera capture...) without loading it into memory.</summary>
        public Task<JsonElement> UploadAsync(string path, Stream stream, string contentType = "application/octet-stream", bool upsert = false,
            string? cacheControl = null, CancellationToken ct = default) =>
            SendJson("POST", ObjectPath(path), Content(stream, contentType), null, Headers(upsert, cacheControl), false, ct);

        /// <summary>Replace an existing file.</summary>
        public Task<JsonElement> UpdateAsync(string path, byte[] bytes, string contentType = "application/octet-stream", string? cacheControl = null,
            CancellationToken ct = default) =>
            SendJson("PUT", ObjectPath(path), Content(bytes, contentType), null, Headers(false, cacheControl), false, ct);

        /// <summary>The file's bytes. With <paramref name="transform"/>, a resized or converted image.</summary>
        public async Task<byte[]> DownloadAsync(string path, TransformOptions? transform = null, CancellationToken ct = default)
        {
            var (_, bytes) = transform != null
                ? await _http.RequestAsync("GET", RenderPath(path, "authenticated"), null, transform.Query(), ct: ct).ConfigureAwait(false)
                : await _http.RequestAsync("GET", ObjectPath(path), ct: ct).ConfigureAwait(false);
            return bytes;
        }

        /// <summary>Download into a stream (e.g. a file) without holding it in memory.</summary>
        public async Task DownloadToAsync(string path, Stream destination, CancellationToken ct = default)
        {
            using var res = await _http.SendAsync("GET", ObjectPath(path), stream: true, ct: ct).ConfigureAwait(false);
            using var body = await res.Content.ReadAsStreamAsync().ConfigureAwait(false);
            await body.CopyToAsync(destination, 81920, ct).ConfigureAwait(false);
        }

        /// <summary>Size, type, version and metadata.</summary>
        public Task<JsonElement> InfoAsync(string path, CancellationToken ct = default) => _http.RequestJsonAsync("GET", ObjectPath(path, "info/"), ct: ct);

        /// <summary>Whether a file exists (and you may read it).</summary>
        public async Task<bool> ExistsAsync(string path, CancellationToken ct = default)
        {
            try
            {
                await InfoAsync(path, ct).ConfigureAwait(false);
                return true;
            }
            catch (BautaException e) when (e.Status == 404 || e.Status == 400)
            {
                return false;
            }
        }

        /// <summary>Delete files.</summary>
        public async Task RemoveAsync(IEnumerable<string> paths, CancellationToken ct = default)
        {
            foreach (var p in paths) await _http.RequestAsync("DELETE", ObjectPath(p), ct: ct).ConfigureAwait(false);
        }

        /// <summary>Files and folders under a prefix.</summary>
        public Task<JsonElement> ListAsync(string prefix = "", int? limit = null, int? offset = null, string? search = null, CancellationToken ct = default) =>
            _http.RequestJsonAsync("POST", "/storage/v1/object/list/" + Http.Encode(Bucket),
                BautaJson.Obj(("prefix", prefix), ("limit", limit), ("offset", offset), ("search", search)), ct: ct);

        /// <summary>Move (rename) a file, optionally to another bucket.</summary>
        public Task<JsonElement> MoveAsync(string fromPath, string toPath, string? destinationBucket = null, CancellationToken ct = default) =>
            _http.RequestJsonAsync("POST", "/storage/v1/object/move", BautaJson.Obj(("bucketId", Bucket), ("sourceKey", fromPath), ("destinationKey", toPath),
                ("destinationBucket", destinationBucket)), ct: ct);

        /// <summary>Copy a file, optionally to another bucket.</summary>
        public Task<JsonElement> CopyAsync(string fromPath, string toPath, string? destinationBucket = null, CancellationToken ct = default) =>
            _http.RequestJsonAsync("POST", "/storage/v1/object/copy", BautaJson.Obj(("bucketId", Bucket), ("sourceKey", fromPath), ("destinationKey", toPath),
                ("destinationBucket", destinationBucket)), ct: ct);

        /// <summary>A time-limited link. With <paramref name="transform"/>, the image size is locked by the signature.</summary>
        public async Task<string> CreateSignedUrlAsync(string path, int expiresIn, TransformOptions? transform = null, bool download = false,
            CancellationToken ct = default)
        {
            var r = await _http.RequestJsonAsync("POST", ObjectPath(path, "sign/"), BautaJson.Obj(("expiresIn", expiresIn), ("transform", transform?.Body())),
                ct: ct).ConfigureAwait(false);
            var url = _http.BaseUrl + r.Str("signedURL");
            return download ? url + (url.Contains('?') ? "&" : "?") + "download=" : url;
        }

        /// <summary>A URL (valid for 2 hours) that lets whoever holds it upload this one object.</summary>
        public async Task<SignedUpload> CreateSignedUploadUrlAsync(string path, bool upsert = false, CancellationToken ct = default)
        {
            var r = await _http.RequestJsonAsync("POST", ObjectPath(path, "upload/sign/"), headers: Headers(upsert, null), ct: ct).ConfigureAwait(false);
            return new SignedUpload(_http.BaseUrl + r.Str("url"), r.Str("token") ?? "", r.Str("path") ?? path);
        }

        /// <summary>Upload with a token from CreateSignedUploadUrlAsync (no sign-in needed).</summary>
        public Task<JsonElement> UploadToSignedUrlAsync(string path, string token, byte[] bytes, string contentType = "application/octet-stream",
            string? cacheControl = null, CancellationToken ct = default) =>
            SendJson("PUT", ObjectPath(path, "upload/sign/"), Content(bytes, contentType), new[] { ("token", token) }, Headers(false, cacheControl), true, ct);

        /// <summary>The URL of a file in a public bucket (no request is made).</summary>
        public string GetPublicUrl(string path, TransformOptions? transform = null) =>
            transform != null ? _http.Url(RenderPath(path, "public"), transform.Query()) : _http.BaseUrl + ObjectPath(path, "public/");
    }
}
