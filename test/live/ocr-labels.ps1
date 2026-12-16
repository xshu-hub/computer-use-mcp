# Windows PowerShell 5.1 WinRT measurement on local synthetic data only.
# The caller owns the temp directory. No screenshots or input.
param([string]$Source, [string]$Root)
$ErrorActionPreference = 'Stop'
. $Source -RecoveryLibrary
. (Join-Path $PSScriptRoot 'render-ocr.ps1') -Root $Root
Get-OcrHelper
$labels = @(
  'Settings', 'System Settings', '安装选项', '保存更改', '桌面设置', '文档编辑器'
  '新建文件', '功能测试', '下一步', '默认浏览器', '打开设置', '计算机管理'
  '工作区名称', '页面布局', '确认关闭', '连接状态', '配置同步', '取消操作'
  '浏览记录', '登陆界面', 'Download', 'Open', 'Confirm', 'Cancel'
  'Profile', 'Preferences', 'History', 'Computer Use', 'File', 'Refresh'
  'Recent', 'Control', 'Continue', 'User account', '关闭程序', '打开下载'
  '下次提醒', '软件更新', '展示更多', '使用帮助', '另存为', '新建标签页'
  '同步中心', '同意并继续', '备份与还原', '我已阅读', '启用代理', '背景颜色'
  '内容审核', '移动到', '欢迎光临', '自动连接', '重新搜索', '仅限本次'
  '阅读模式', '直接退出', '完成任务', '添加用户', '语言设置', '工具列表'
  '浏览器配置', '校验结果', '防止重复提交', '继续使用', '显示更多', '关于我们'
  '复制链接', '返回首页', '文件夹', '保存成功', '工作流程', '应用商店'
  '清空历史记录', '管理页面', '确定', '取消', '应用', '设置'
  '重试', '输入法', 'Menu', 'Search', 'Close', 'Developer'
  'Go back', 'Reopen', 'Standard', 'Open file', 'Edit rule', 'Reset'
  'Help', 'Save', 'Update', 'Privacy', 'Font size', 'Task Manager'
)
$png = Join-Path $Root 'corpus sample.png'
foreach ($hint in @('AntiAliasGridFit', 'ClearTypeGridFit')) {
  for ($index = 0; $index -lt $labels.Count; $index++) {
    $label = $labels[$index]
    $face = if ([int]$label[0] -gt 128) { 'Microsoft YaHei UI' } else { 'Segoe UI' }
    foreach ($size in @(11, 12, 13, 14, 16)) {
      Write-OcrTestLine 'corpus' $label $face $size $hint
      $read = Invoke-Ocr -PngBytes ([IO.File]::ReadAllBytes($png)) -Language zh-Hans
      [ordered]@{
        index = $index
        hint = $hint
        size = $size
        expected = $label
        actual = $read.text.Trim()
        language = $read.language
        scale = $read.readScale
      } | ConvertTo-Json -Compress
    }
  }
}
