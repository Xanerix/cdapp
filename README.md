# cdapp

非官方 KOOK 精简客户端，基于 Tauri 2、SolidJS 与 Bun 构建。

本项目与 KOOK 官方无关。

## 桌面端登录

打开「KOOK → 登录」，可选择扫码、手机号验证码或手机号密码登录。手机号默认区号为 +86，其他地区可修改区号。验证码登录需要按 KOOK 提示完成人机验证，未注册的手机号可能创建新账号。切换登录方式会清空密码和验证码。

OOPZ 支持手机号验证码和密码登录。两个平台可以分别登录，确认账号后点击「进入 cdapp」。Android 端的使用与构建说明见 [移动端文档](mobile/README.md)。

## 开发

```sh
git submodule update --init
bun install
bun tauri dev
```

## 构建

```sh
bun tauri build
```

## 许可证

本项目以 GNU General Public License v3.0 发布。
