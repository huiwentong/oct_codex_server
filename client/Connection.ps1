if (!('PersonalCodex.Connection' -as [type])) {
    # HttpWebRequest supports the per-connection certificate pin on Windows
    # PowerShell 5.1. Newer .NET versions flag the same API as obsolete.
    $compileOptions = @{}
    if ($PSVersionTable.PSEdition -eq 'Core') {
        $compileOptions.CompilerOptions = '/nowarn:SYSLIB0014'
    }
    Add-Type @compileOptions -TypeDefinition @'
using System;
using System.Text;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
namespace PersonalCodex {
    public class Connection {
        private readonly string pin;
        private readonly Uri url;
        private readonly string token;
        public Connection(string address, string fingerprint, string key) {
            url = new Uri(address);
            if (url.Scheme != "https" || url.HostNameType != UriHostNameType.IPv4 ||
                url.UserInfo.Length != 0 || url.AbsolutePath != "/" || url.Query.Length != 0 || url.Fragment.Length != 0)
                throw new ArgumentException("Invalid endpoint");
            pin = fingerprint;
            token = key;
        }
        private bool Match(object sender, X509Certificate cert, X509Chain chain, SslPolicyErrors errors) {
            if (cert == null || (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != 0) return false;
            using (var actual = new X509Certificate2(cert))
            using (var sha = SHA256.Create()) {
                return actual.NotBefore <= DateTime.Now && actual.NotAfter >= DateTime.Now &&
                    Convert.ToBase64String(sha.ComputeHash(actual.RawData)) == pin;
            }
        }
        public string Request(string path, string json) {
            return Send(path, String.IsNullOrEmpty(json) ? "GET" : "POST", json);
        }
        public string Send(string path, string method, string json) {
            var target = new Uri(url,path);
            if (target.Scheme != url.Scheme || target.Authority != url.Authority)
                throw new ArgumentException("Unexpected API origin");
            var request = (HttpWebRequest)WebRequest.Create(target);
            request.Method = method;
            request.Proxy = null;
            request.AllowAutoRedirect = false;
            request.KeepAlive = false;
            bool generating = method == "POST" && path.StartsWith("/v1/");
            request.Timeout = generating ? System.Threading.Timeout.Infinite : 60000;
            request.ReadWriteTimeout = request.Timeout;
            request.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
            request.ServerCertificateValidationCallback = Match;
            if (!String.IsNullOrEmpty(json)) {
                var body = Encoding.UTF8.GetBytes(json);
                request.ContentType = "application/json";
                request.ContentLength = body.Length;
                using (var stream = request.GetRequestStream()) stream.Write(body, 0, body.Length);
            }
            WebResponse response;
            try { response = request.GetResponse(); }
            catch (WebException e) {
                if (e.Response == null) throw;
                response = e.Response;
            }
            using (response)
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                return reader.ReadToEnd();
        }

    }
}
'@
}
$endpoint = Get-Content -Raw -LiteralPath "$PSScriptRoot\endpoint.json" | ConvertFrom-Json
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Read-ProtectedToken([string]$Path) {
    Add-Type -AssemblyName System.Security
    $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path),$null,'CurrentUser')
    try { [Text.Encoding]::ASCII.GetString($bytes) } finally { [Array]::Clear($bytes,0,$bytes.Length) }
}
