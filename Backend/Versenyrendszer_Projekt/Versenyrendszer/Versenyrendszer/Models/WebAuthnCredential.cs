using System.ComponentModel.DataAnnotations;

namespace Versenyrendszer.Models
{
    public class WebAuthnCredential
    {
        public int Id { get; set; }

        public int UserId { get; set; }

        [MaxLength(512)]
        public string CredentialId { get; set; } = string.Empty; // Base64Url raw credential ID

        [MaxLength(2048)]
        public string PublicKeySpki { get; set; } = string.Empty; // Base64 DER SubjectPublicKeyInfo

        public int Algorithm { get; set; } = -7; // -7 = ES256, -257 = RS256

        public uint SignCount { get; set; } = 0;

        [MaxLength(128)]
        public string DeviceName { get; set; } = string.Empty;

        [MaxLength(128)]
        public string Transports { get; set; } = string.Empty;

        [MaxLength(64)]
        public string CreatedAt { get; set; } = string.Empty;

        [MaxLength(64)]
        public string LastUsedAt { get; set; } = string.Empty;
    }
}
