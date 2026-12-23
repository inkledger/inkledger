import { X509Certificate } from "node:crypto";
import { describe, expect, it } from "vitest";
import { selfSignedCert } from "./saml";

describe("the SAML simulator's certificate", () => {
  // A random serial starts with a zero byte now and then: written as it is, OpenSSL refuses the certificate.
  it.each([
    ["1122334455667788", "1122334455667788"],
    ["8022334455667788", "8022334455667788"],
    ["0022334455667788", "22334455667788"],
    ["0082334455667788", "82334455667788"],
    ["0000334455667788", "334455667788"],
    ["0000000000000000", "00"],
  ])("serial %s can be read", (serial, read) => {
    const { certPem } = selfSignedCert("test", Buffer.from(serial, "hex"));
    expect(new X509Certificate(certPem).serialNumber.toLowerCase().padStart(2, "0")).toBe(read);
  });
});
