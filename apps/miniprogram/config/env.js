// 按运行环境自动选择：开发版 → dev；体验版/正式版 → prod（无需手动改常量，避免发版遗漏）
// prod 域名需加入小程序后台「request 合法域名」
const BASE_URLS = {
  // 开发/联调：阿里云服务器上的测试栈（MOCK 模式），经 nginx http 反代
  dev: 'http://liaoyu.euterpek.top',
  prod: 'https://CHANGE_ME.example.com',
};

function detectEnvVersion() {
  try {
    return wx.getAccountInfoSync().miniProgram.envVersion || 'develop';
  } catch (_e) {
    return 'develop';
  }
}

const envVersion = detectEnvVersion();
const ENV = envVersion === 'develop' ? 'dev' : 'prod';

module.exports = { baseURL: BASE_URLS[ENV], isDev: ENV === 'dev', envVersion };
