# Notices

AAS is licensed under Apache-2.0 (decision log §18), held by Notoris Technologies Limited (§71). The root `LICENSE` is
`LICENSE-Apache-2.0.txt` here, the Apache-2.0 text exactly as Apache publishes it; the root `NOTICE` names the product
and the copyright holder. Every release carries both.

Every release also carries `THIRD-PARTY-NOTICES.md` (`scripts/release.mjs` `notices`). It lists:
- every package it ships, every crate the sandbox helper is built from, and the Node runtime, each with its version,
  licence and licence text;
- the Laya weights' attribution.

A component under a licence outside `ALLOWED_LICENCES`, or with no licence text to be found, stops the release.

`onnxruntime-1.30.0-ThirdPartyNotices.txt` is ONNX Runtime's own notices for the components its native library bundles,
taken unchanged from its official 1.30.0 package on PyPI (`onnxruntime-1.30.0-cp313-cp313-macosx_14_0_arm64.whl`,
SHA-256 `05e4fc41711d1f4abd19a9124b5be7a65a506cb2670a7f14b16162ef13c58134`), since its GitHub repository no longer
answers (decision log §72). Releases append it to `THIRD-PARTY-NOTICES.md`; upgrading `onnxruntime-node` needs the
matching file, or the release stops.
