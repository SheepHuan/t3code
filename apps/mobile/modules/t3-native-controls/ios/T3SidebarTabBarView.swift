import ExpoModulesCore
import UIKit

private final class WorkspaceTabBar: UITabBar {
  var onContentLayout: ((CGRect) -> Void)?

  override func layoutSubviews() {
    super.layoutSubviews()
    // iOS 26.6 doesn't copy item identifiers onto its tab buttons; the bar holds no other controls.
    let identified = tabButtons(in: self) { $0.accessibilityIdentifier?.hasPrefix("workspace-tab-") == true }
    let candidates = identified.isEmpty ? tabButtons(in: self) { _ in true } : identified
    // Pressing a tab adds a magnified copy of the row for the glass lens, without identifiers.
    // Sizing compose from it leaves compose enlarged until the bar lays out again.
    // The copy is many points larger; the tolerance only absorbs conversion rounding.
    let buttons = candidates.filter {
      let size = convert($0.bounds, from: $0).size
      return abs(size.width - $0.bounds.width) < 1 && abs(size.height - $0.bounds.height) < 1
    }
    let row = buttons.reduce(CGRect.null) { $0.union(convert($1.bounds, from: $1)) }
    if !row.isNull { onContentLayout?(row) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    invalidateIntrinsicContentSize()
  }

  private func tabButtons(in view: UIView, matching match: (UIView) -> Bool) -> [UIView] {
    view.subviews.filter { !$0.isHidden }.flatMap { subview in
      if subview is UIControl, match(subview) { return [subview] }
      return tabButtons(in: subview, matching: match)
    }
  }
}

final class T3SidebarTabBarView: ExpoView, UITabBarDelegate {
  let onSelectionChange = EventDispatcher()
  let onCompose = EventDispatcher()
  private let tabBar = WorkspaceTabBar()
  private let composeButton = UIButton(type: .system)
  private lazy var tabBarTrailing = tabBar.trailingAnchor.constraint(equalTo: trailingAnchor)
  private var itemsByTab: [String: UITabBarItem] = [:]
  var tabs = ["threads", "requirements", "pullRequests", "usage", "settings"] {
    didSet { if tabs != oldValue { updateItems() } }
  }
  var labels: [String: String] = [:] {
    didSet {
      guard labels != oldValue else { return }
      composeButton.accessibilityLabel = labels["newThread"] ?? "New chat"
      prepareItems()
      updateItems()
    }
  }
  private static let botBadgeColor = UIColor(
    red: 250.0 / 255.0,
    green: 81.0 / 255.0,
    blue: 81.0 / 255.0,
    alpha: 1.0
  )
  private lazy var iconBundle: Bundle? =
    Bundle(for: Self.self).url(forResource: "T3NativeControlIcons", withExtension: "bundle").flatMap(Bundle.init(url:))
  var botPetStyle = "hakimi" {
    didSet {
      guard botPetStyle != oldValue else { return }
      updateBotItem()
    }
  }
  var botCustomIconUri: String? {
    didSet {
      guard botCustomIconUri != oldValue else { return }
      updateBotItem()
    }
  }
  var botBadgeValue: String? {
    didSet {
      guard botBadgeValue != oldValue else { return }
      updateBotItem()
    }
  }
  var selectedTab = "threads" { didSet { updateSelection() } }
  var selectedColor: UIColor = .label { didSet { tabBar.tintColor = selectedColor } }
  var unselectedColor: UIColor = .secondaryLabel {
    didSet { tabBar.unselectedItemTintColor = unselectedColor }
  }
  var barColor: UIColor = .systemBackground {
    didSet {
      if #available(iOS 26.0, *) { return }
      let appearance = UITabBarAppearance()
      appearance.configureWithOpaqueBackground()
      appearance.backgroundColor = barColor
      tabBar.standardAppearance = appearance
      tabBar.scrollEdgeAppearance = appearance
    }
  }
  var compact = false {
    didSet {
      tabBarTrailing.constant = showsCompose ? (compact ? -64 : -74) : 0
      tabBar.setNeedsLayout()
    }
  }
  var showsCompose = false {
    didSet {
      composeButton.isHidden = !showsCompose
      tabBarTrailing.constant = showsCompose ? (compact ? -64 : -74) : 0
      setNeedsLayout()
      // JS moves this view's edge by the same amount, so the bar keeps its frame and won't lay
      // itself out; compose is placed only from that layout.
      tabBar.setNeedsLayout()
    }
  }
  var composeLabel = "" {
    didSet { composeButton.accessibilityLabel = composeLabel }
  }
  var appearance = "light" {
    didSet { overrideUserInterfaceStyle = appearance == "dark" ? .dark : .light }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    tabBar.itemPositioning = .fill
    // iPad's regular bar uses a compressed inline row even with fill positioning.
    // This floating sidebar control needs the same full-size items as a phone bar.
    if #available(iOS 17.0, *) {
      tabBar.traitOverrides.horizontalSizeClass = .compact
    }
    tabBar.delegate = self
    tabBar.translatesAutoresizingMaskIntoConstraints = false
    addSubview(tabBar)
    NSLayoutConstraint.activate([
      tabBar.leadingAnchor.constraint(equalTo: leadingAnchor),
      tabBarTrailing,
      tabBar.bottomAnchor.constraint(equalTo: bottomAnchor),
    ])
    // UIKit's floating row changes with window geometry. Follow its laid-out items
    // instead of estimating their position from a second set of safe-area updates.
    tabBar.onContentLayout = { [weak self] frame in self?.layoutCompose(alongside: frame) }
    composeButton.addAction(UIAction { [weak self] _ in self?.onCompose() }, for: .touchUpInside)
    composeButton.isHidden = true
    addSubview(composeButton)
    configureCompose()
    prepareItems()
    updateItems()
  }

  private func configureCompose() {
    var configuration: UIButton.Configuration
    if #available(iOS 26.0, *) {
      configuration = .glass()
    } else {
      configuration = .gray()
    }
    configuration.cornerStyle = .capsule
    configuration.baseForegroundColor = .label
    configuration.image = tabIcon(UIImage(systemName: "square.and.pencil"))
    composeButton.configuration = configuration
  }

  private func prepareItems() {
    let pullRequestIcon = UIImage(named: "pull-request", in: iconBundle, compatibleWith: nil)?.withRenderingMode(.alwaysTemplate)
    let labels = [
      "threads": "Chats", "bot": "Bot", "requirements": "Requirements", "pullRequests": "PRs",
      "workbench": "Workbench", "issues": "Issues", "workflows": "Workflows", "usage": "Usage",
      "settings": "Settings",
    ]
    let issueIcon = UIImage(named: "issue", in: iconBundle, compatibleWith: nil)?.withRenderingMode(.alwaysTemplate)
    let symbols = [
      "threads": "text.bubble", "requirements": "list.clipboard", "workbench": "square.grid.2x2",
      "workflows": "point.3.connected.trianglepath.dotted", "usage": "chart.bar.xaxis",
      "settings": "gearshape",
    ]
    for (tab, label) in labels {
      let item: UITabBarItem
      if tab == "bot" {
        item = UITabBarItem(title: nil, image: nil, tag: 0)
        applyBotItemAppearance(item)
      } else {
        let icon = tab == "pullRequests" ? pullRequestIcon : tab == "issues" ? issueIcon : UIImage(systemName: symbols[tab] ?? "circle")
        item = UITabBarItem(title: nil, image: tabIcon(icon), tag: 0)
      }
      item.accessibilityLabel = self.labels[tab] ?? label
      item.accessibilityIdentifier = "workspace-tab-\(tab)"
      itemsByTab[tab] = item
    }
  }

  private func decodedCustomBotIcon() -> UIImage? {
    guard let uri = botCustomIconUri, !uri.isEmpty, let range = uri.range(of: ";base64,") else {
      return nil
    }
    let base64 = String(uri[range.upperBound...])
    guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters),
      let image = UIImage(data: data),
      image.size.width > 0,
      image.size.height > 0
    else {
      return nil
    }
    return tabIcon(image, renderingMode: .alwaysOriginal)
  }

  private func applyBotItemAppearance(_ item: UITabBarItem) {
    if let customIcon = decodedCustomBotIcon() {
      item.image = customIcon
      item.selectedImage = customIcon
    } else if botPetStyle == "hakimi", let rawIcon = UIImage(named: "bot-pet-hakimi", in: iconBundle, compatibleWith: nil) {
      let originalIcon = tabIcon(rawIcon, renderingMode: .alwaysOriginal)
      item.image = originalIcon
      item.selectedImage = originalIcon
    } else {
      let assetName = botPetStyle == "pixel_cat" ? "bot-pet-pixel-cat" : "bot-pet-dewey"
      let rawIcon =
        UIImage(named: assetName, in: iconBundle, compatibleWith: nil)?.withRenderingMode(.alwaysTemplate)
        ?? UIImage(systemName: "cat")
      item.image = tabIcon(rawIcon, renderingMode: .alwaysTemplate)
      item.selectedImage = nil
    }
    let normalizedBadge = botBadgeValue?.isEmpty == false ? botBadgeValue : nil
    item.badgeValue = normalizedBadge
    item.badgeColor = Self.botBadgeColor
  }

  private func updateBotItem() {
    guard let item = itemsByTab["bot"] else { return }
    applyBotItemAppearance(item)
  }

  private func updateItems() {
    tabBar.items = tabs.enumerated().compactMap { index, tab in
      guard let item = itemsByTab[tab] else { return nil }
      item.tag = index
      return item
    }
    updateSelection()
  }

  private func layoutCompose(alongside frame: CGRect) {
    guard showsCompose, frame.height > 0 else { return }
    let row = convert(frame, from: tabBar)
    let size = row.height + 8
    composeButton.frame = CGRect(x: row.maxX + 16, y: row.midY - size / 2, width: size, height: size)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if showsCompose, let target = composeButton.hitTest(convert(point, to: composeButton), with: event) {
      return target
    }
    return tabBar.hitTest(convert(point, to: tabBar), with: event)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    updateSelection()
  }

  // Give symbols and bitmap assets the same image box; UIKit otherwise scales symbols independently.
  private func tabIcon(
    _ image: UIImage?,
    renderingMode: UIImage.RenderingMode = .alwaysTemplate
  ) -> UIImage? {
    guard let image, image.size.width > 0, image.size.height > 0 else { return nil }
    let canvas = CGSize(width: 28, height: 28)
    let scale = min(24 / image.size.width, 24 / image.size.height)
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    return UIGraphicsImageRenderer(size: canvas).image { _ in
      image.draw(in: CGRect(x: (canvas.width - size.width) / 2, y: (canvas.height - size.height) / 2, width: size.width, height: size.height))
    }.withRenderingMode(renderingMode)
  }

  private func updateSelection() {
    guard let item = itemsByTab[selectedTab], tabBar.items?.contains(item) == true else { return }
    guard tabBar.selectedItem !== item else { return }
    tabBar.selectedItem = item
  }

  func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
    guard tabs.indices.contains(item.tag) else { return }
    onSelectionChange(["tab": tabs[item.tag]])
  }
}
