"""The 'dp4' side-route must not inherit the CMRI base gateway's model alias.

Regression: HUANXIN_DP4_UPSTREAM_MODEL is overloaded. The CMRI base gateway's
legacy dp4 alias maps it to "DeepSeek-V4" (exported by cmri.env), while the
aihuanxin DeepSeek-V4 subscription (the dp4 side-route) serves "deepseek_v4".
future-code.sh does not clobber already-exported vars, so a shell that had
sourced cmri.env sent "DeepSeek-V4" to the subscription endpoint, which 404s;
the proxy surfaced it as HTTP 500 "subscription route not found". The side
route must therefore resolve its model id independently of the base alias.

No network or real credentials are used here.
"""
import importlib.util
import os
from pathlib import Path
import types
import unittest


ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("dp4_route_model_proxy", ROOT / "future_huanxin_future_proxy.py")
proxy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy)


def make_server() -> types.SimpleNamespace:
    return types.SimpleNamespace(
        upstream_url="http://127.0.0.1:1/v1/chat/completions",
        upstream_token="Bearer fixture",
        model_name="GLM-5.3",
        appcode="",
        max_input_chars=100000,
        insecure=False,
    )


def make_body(model: str) -> dict:
    return {"model": model, "messages": [{"role": "user", "content": "hi"}], "max_tokens": 8}


class Dp4RouteModelTests(unittest.TestCase):
    def setUp(self):
        self._saved = dict(os.environ)
        for key in list(os.environ):
            if key.startswith("HUANXIN_DP4") or key.startswith("HUANXIN_GLM53"):
                del os.environ[key]

    def tearDown(self):
        os.environ.clear()
        os.environ.update(self._saved)

    def test_side_route_ignores_cmri_base_alias(self):
        os.environ.update({
            "HUANXIN_DP4_BASE_URL": "https://side.example/v1/chat/completions",
            "HUANXIN_DP4_API_KEY": "side-key",
            # What cmri.env exports for the base gateway's legacy alias.
            "HUANXIN_DP4_UPSTREAM_MODEL": "DeepSeek-V4",
        })
        server = make_server()
        body = make_body("dp4")
        upstream_body = proxy.build_upstream_body(server, body)
        self.assertEqual(upstream_body["model"], "deepseek_v4")
        request = proxy.build_upstream_request(server, upstream_body, body)
        self.assertEqual(request.full_url, "https://side.example/v1/chat/completions")

    def test_side_route_model_can_be_overridden(self):
        os.environ.update({
            "HUANXIN_DP4_BASE_URL": "https://side.example/v1/chat/completions",
            "HUANXIN_DP4_API_KEY": "side-key",
            "HUANXIN_DP4_UPSTREAM_MODEL": "DeepSeek-V4",
            "HUANXIN_DP4_ROUTE_MODEL": "custom_v4",
        })
        server = make_server()
        upstream_body = proxy.build_upstream_body(server, make_body("dp4"))
        self.assertEqual(upstream_body["model"], "custom_v4")

    def test_base_gateway_alias_still_uses_upstream_model(self):
        # No side-route endpoint configured: dp4 stays the base gateway alias.
        os.environ["HUANXIN_DP4_UPSTREAM_MODEL"] = "DeepSeek-V4"
        server = make_server()
        upstream_body = proxy.build_upstream_body(server, make_body("dp4"))
        self.assertEqual(upstream_body["model"], "DeepSeek-V4")

    def test_glm53_side_route_defaults_to_subscription_id(self):
        os.environ.update({
            "HUANXIN_GLM53FLASH_BASE_URL": "https://qdlake.example",
            "HUANXIN_GLM53FLASH_API_KEY": "side-key",
        })
        server = make_server()
        upstream_body = proxy.build_upstream_body(server, make_body("GLM-5.3-Flash-W8A8"))
        self.assertEqual(upstream_body["model"], "glm53-flash")


if __name__ == "__main__":
    unittest.main()
