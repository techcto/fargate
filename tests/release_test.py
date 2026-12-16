import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('render_release', Path(__file__).resolve().parents[1] / 'bin/render-release.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTest(unittest.TestCase):
    def test_release_pins_image_and_both_provider_versions_without_enabling_routing(self):
        image = '123456789012.dkr.ecr.us-east-1.amazonaws.com/apphub@sha256:' + 'a' * 64
        template = release.render('0.1.17', image)
        self.assertEqual(template['Parameters']['TenantRouterImage']['Default'], image)
        self.assertEqual(template['Parameters']['TenantRoutingArtifactVersion']['Default'], '0.1.17')
        self.assertEqual(template['Parameters']['EnableTenantRouting']['Default'], 'false')
        self.assertEqual(template['Resources']['TenantServicesProvider']['Properties']['Code']['S3Key'], 'cloudformation/fargate/0.1.17/tenant-services.zip')

    def test_mutable_images_and_invalid_versions_are_rejected(self):
        with self.assertRaises(ValueError): release.render('0.1.17', 'registry/router:latest')
        with self.assertRaises(ValueError): release.render('../unsafe', 'registry/router@sha256:' + 'a' * 64)

    def test_cloud_router_uses_verified_delivery_with_standalone_fallback(self):
        template = release.render('0.1.23', '123456789012.dkr.ecr.us-east-1.amazonaws.com/apphub@sha256:' + 'a' * 64)
        self.assertEqual(template['Parameters']['CloudImageRouter']['Default'], '')
        self.assertEqual(template['Resources']['TenantRouting']['Properties']['Parameters']['RouterImage'],
                         {'Fn::If': ['HasCloudImageRouter', {'Ref': 'CloudImageRouter'}, {'Ref': 'TenantRouterImage'}]})
        self.assertIn('CloudImageRouter', template['Metadata']['Cloud::Interface']['HiddenParameters'])
